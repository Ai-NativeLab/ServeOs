import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy";
import { getTenantSettings } from "@/server/tenancy/settings";
import { branches } from "@/server/branches/schema";
import { localDateKey } from "@/server/branches/slots";
import { RATE_RULES } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { isValidCustomerPhone, normalizePhone, phoneKey } from "@/lib/phone";
import { isCheckoutFieldKey, type CheckoutAnswer } from "@/lib/checkout-fields";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import {
  missedOrders, type MissedCartLine, type MissedFormValues, type MissedOrderReason, type MissedSource,
} from "./schema";

/** Minutes after capture the WhatsApp follow-up becomes due (spec §5). */
export const DEFAULT_FOLLOW_UP_MINUTES = 30;
export const MAX_FOLLOW_UP_MINUTES = 1440;
/** The store-wide target in the rate ledger (one per store). */
export const STORE_CAPTURE_TARGET = "missed-order:store";

const MAX_LINES = 50;
const MAX_TEXT = 500;

export type CaptureMissedOrderInput = {
  branchId: string | null;
  customerName?: string | null;
  phone: string;
  cart: unknown;
  formValues?: unknown;
  reason: MissedOrderReason;
  reasonDetail?: string | null;
  source?: unknown;
  whatsappConsent?: boolean;
  /** The client address, for the ledger only — never stored on the record. */
  ip: string | null;
  now?: Date;
};

export type CaptureMissedOrderResult =
  | { status: "captured" | "updated"; id: string }
  | { status: "skipped"; reason: "no_phone" | "empty_cart" | "rate_limited" };

const str = (v: unknown, max = MAX_TEXT): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};

/** An explicit allowlist over whatever the browser sent: nothing else reaches a jsonb column. */
export function sanitizeCart(raw: unknown): MissedCartLine[] {
  if (!Array.isArray(raw)) return [];
  const out: MissedCartLine[] = [];
  for (const item of raw.slice(0, MAX_LINES)) {
    if (typeof item !== "object" || item === null) continue;
    const l = item as Record<string, unknown>;
    const productId = str(l.productId, 64);
    const quantity = Number(l.quantity);
    if (!productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) continue;
    const unitPrice = Number(l.unitPrice);
    const dims = typeof l.dimensions === "object" && l.dimensions !== null ? (l.dimensions as Record<string, unknown>) : null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    out.push({
      productId,
      ...(str(l.variantId, 64) ? { variantId: str(l.variantId, 64)! } : {}),
      quantity,
      selectedOptionIds: Array.isArray(l.selectedOptionIds) ? l.selectedOptionIds.filter((x): x is string => typeof x === "string").slice(0, 50).map((x) => x.slice(0, 64)) : [],
      ...(dims ? { dimensions: { lengthMm: num(dims.lengthMm), widthMm: num(dims.widthMm), thicknessMm: num(dims.thicknessMm) } } : {}),
      nameEn: str(l.nameEn, 200) ?? "",
      nameAr: str(l.nameAr, 200) ?? "",
      unitPrice: Number.isFinite(unitPrice) && unitPrice >= 0 ? Math.round(unitPrice * 100) / 100 : 0,
    });
  }
  return out;
}

export function sanitizeFormValues(raw: unknown): MissedFormValues {
  if (typeof raw !== "object" || raw === null) return {};
  const v = raw as Record<string, unknown>;
  const answers: CheckoutAnswer[] = Array.isArray(v.answers)
    ? v.answers.slice(0, 20).flatMap((a): CheckoutAnswer[] => {
        if (typeof a !== "object" || a === null) return [];
        const x = a as Record<string, unknown>;
        const value = str(x.value);
        if (!isCheckoutFieldKey(x.key) || !value) return [];
        return [{ key: x.key, labelEn: str(x.labelEn, 60) ?? x.key, labelAr: str(x.labelAr, 60) ?? x.key, value }];
      })
    : [];
  return {
    fulfillmentType: v.fulfillmentType === "delivery" ? "delivery" : v.fulfillmentType === "pickup" ? "pickup" : undefined,
    areaId: str(v.areaId, 64),
    areaName: str(v.areaName, 200),
    addressText: str(v.addressText),
    notes: str(v.notes),
    paymentMethod: str(v.paymentMethod, 32),
    answers,
  };
}

export function sanitizeSource(raw: unknown): MissedSource {
  if (typeof raw !== "object" || raw === null) return {};
  const v = raw as Record<string, unknown>;
  return {
    locale: v.locale === "ar" ? "ar" : v.locale === "en" ? "en" : undefined,
    path: str(v.path, 200) ?? undefined,
    referrerHost: str(v.referrerHost, 200),
    sessionId: str(v.sessionId, 64) ?? undefined,
  };
}

export function hashRestoreToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function withinCaptureLimits(tx: Tx, tenantId: string, ip: string | null, key: string, now: Date): Promise<boolean> {
  await lockRateLimits(tx, tenantId);
  const byPhone: RateSubject = { tenantId, kind: "missed_order_capture", ip, target: key, customerId: null, now };
  const byStore: RateSubject = { tenantId, kind: "missed_order_store", ip: null, target: STORE_CAPTURE_TARGET, customerId: null, now };
  if (!(await isWithinLimits(tx, byPhone, RATE_RULES.missed_order_capture))) return false;
  if (!(await isWithinLimits(tx, byStore, RATE_RULES.missed_order_store))) return false;
  await recordRateEvent(tx, byPhone);
  await recordRateEvent(tx, byStore);
  return true;
}

/**
 * Keeps what a shopper tried to buy when their checkout did not become an
 * order (spec §2). Never throws for the shopper's sake — a capture that cannot
 * happen is `skipped`. One OPEN record per store, phone and store-local day:
 * a later capture that day updates it.
 *
 * Writes no audit event, deliberately (allowlisted in audit/coverage.ts): it
 * is an anonymous visitor's request, like a payment-receipt upload, and an
 * anonymous request must not be able to grow the store's hash-chained audit
 * trail. Every merchant action on the record is audited.
 */
export async function captureMissedOrder(tenantId: string, input: CaptureMissedOrderInput): Promise<CaptureMissedOrderResult> {
  const now = input.now ?? new Date();
  const tenant = await getTenantById(tenantId);
  const country = tenant?.country ?? "EG";
  if (!input.phone || !isValidCustomerPhone(input.phone, country)) return { status: "skipped", reason: "no_phone" };
  const cart = sanitizeCart(input.cart);
  if (cart.length === 0) return { status: "skipped", reason: "empty_cart" };
  const phone = normalizePhone(input.phone);
  const key = phoneKey(phone);
  const day = localDateKey(now, tenant?.timezone ?? "Africa/Cairo");
  const formValues = sanitizeFormValues(input.formValues);
  const source = sanitizeSource(input.source);
  const consent = input.whatsappConsent === true;
  const delay = (await getTenantSettings(tenantId)).missedOrderFollowUpMinutes ?? DEFAULT_FOLLOW_UP_MINUTES;

  return withTenant(tenantId, async (tx): Promise<CaptureMissedOrderResult> => {
    if (!(await withinCaptureLimits(tx, tenantId, input.ip, key, now))) return { status: "skipped", reason: "rate_limited" };
    let branchId: string | null = null;
    if (input.branchId) {
      const [b] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId)).limit(1);
      branchId = b?.id ?? null;
    }
    const values = {
      branchId, customerName: str(input.customerName, 120), phone, cart, formValues, source,
      reason: input.reason, reasonDetail: str(input.reasonDetail, 64), sessionId: source.sessionId ?? null, updatedAt: now,
    };
    const [open] = await tx.select().from(missedOrders)
      .where(and(eq(missedOrders.phoneKey, key), eq(missedOrders.captureDay, day), eq(missedOrders.status, "open")))
      .limit(1).for("update");
    if (open) {
      const becameConsented = consent && !open.whatsappConsent;
      await tx.update(missedOrders).set({
        ...values,
        whatsappConsent: open.whatsappConsent || consent,
        ...(becameConsented && !open.followUpDueAt ? { followUpDueAt: new Date(now.getTime() + delay * 60_000) } : {}),
      }).where(eq(missedOrders.id, open.id));
      return { status: "updated", id: open.id };
    }
    const [row] = await tx.insert(missedOrders).values({
      tenantId, ...values, phoneKey: key, captureDay: day, whatsappConsent: consent,
      followUpDueAt: consent ? new Date(now.getTime() + delay * 60_000) : null, createdAt: now,
    }).returning({ id: missedOrders.id });
    return { status: "captured", id: row.id };
  });
}

/**
 * After an order is placed from the storefront (spec §2): the checkout's own
 * open records are deleted — a checkout that completed was never missed —
 * and a record restored through its cart link becomes `converted`.
 *
 * The deletion is not itself an audit event: it only withdraws what an
 * anonymous capture wrote in the same visit. The conversion is audited.
 */
export async function resolveMissedOnPlacement(
  tx: Tx, tenantId: string, input: { orderId: string; sessionId?: string | null; restoreToken?: string | null; now?: Date },
): Promise<{ cleared: number; convertedId: string | null }> {
  const now = input.now ?? new Date();
  let convertedId: string | null = null;
  if (input.restoreToken) {
    const [row] = await tx.update(missedOrders).set({ status: "converted", convertedOrderId: input.orderId, convertedAt: now, updatedAt: now })
      .where(and(
        eq(missedOrders.restoreTokenHash, hashRestoreToken(input.restoreToken)),
        inArray(missedOrders.status, ["open", "followed_up"]),
        sql`${missedOrders.restoreExpiresAt} > ${now}`,
      ))
      .returning({ id: missedOrders.id });
    convertedId = row?.id ?? null;
    if (row) {
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action: "missed_order.converted", entityType: "missed_order", entityId: row.id,
        summary: "Missed order recovered: the shopper ordered from the cart link",
        metadata: { orderId: input.orderId, via: "restore_link" }, actorType: "customer",
      }, tx);
    }
  }
  let cleared = 0;
  if (input.sessionId) {
    const gone = await tx.delete(missedOrders)
      .where(and(eq(missedOrders.sessionId, input.sessionId), eq(missedOrders.status, "open")))
      .returning({ id: missedOrders.id });
    cleared = gone.length;
  }
  return { cleared, convertedId };
}
