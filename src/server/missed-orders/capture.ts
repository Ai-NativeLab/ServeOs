import { createHash } from "node:crypto";
import { and, eq, gt, inArray, like, or, sql } from "drizzle-orm";
import { orders } from "@/server/ordering/schema";
import { withTenant, type Tx } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy";
import { getTenantSettings } from "@/server/tenancy/settings";
import { branches, deliveryAreas } from "@/server/branches/schema";
import { localDateKey } from "@/server/branches/slots";
import { RATE_RULES } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { isValidCustomerPhone, normalizePhone, phoneKey } from "@/lib/phone";
import { sanitizeCapturedAnswers } from "@/lib/checkout-fields";
import { getCheckoutFieldsForCountry } from "@/server/checkout-config";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { isUuid } from "@/lib/uuid";
import { cartFromCatalogue } from "./cart";
import { claimPlatformSlot } from "./platform-ledger";
import {
  missedOrders, missedOrderRestoreLinks, isProtectionRefusal, type MissedFormValues, type MissedOrderReason, type MissedSource,
} from "./schema";

/** Minutes after capture the WhatsApp follow-up becomes due (spec §5). */
export const DEFAULT_FOLLOW_UP_MINUTES = 30;
export const MAX_FOLLOW_UP_MINUTES = 1440;
/** The store-wide target in the rate ledger (one per store). */
export const STORE_CAPTURE_TARGET = "missed-order:store";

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
  /** The checkout session, from the server-signed checkout token — never the body. */
  sessionId: string;
  /** A signed-in shopper, resolved by the caller from their session cookie. */
  customerId?: string | null;
  whatsappConsent?: boolean;
  /** The client address, for the ledger only — never stored on the record. */
  ip: string | null;
  now?: Date;
};

export type CaptureMissedOrderResult =
  | { status: "captured" | "updated"; id: string }
  | { status: "skipped"; reason: "no_phone" | "empty_cart" | "rate_limited" | "ordered" };

/** What a converted record keeps: status, the order link, dates, branch, reason. The rest is deleted (review fix). */
export const SCRUBBED: Partial<typeof missedOrders.$inferInsert> = {
  customerName: null, phone: null, phoneKey: null, customerId: null, cart: [], formValues: {}, source: {},
  whatsappConsent: false, consentSessionId: null,
};

const str = (v: unknown, max = MAX_TEXT): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
};

/** The non-answer form values, as an explicit allowlist. Answers and notes are judged by the field rules. */
export function sanitizeFormValues(raw: unknown): MissedFormValues {
  if (typeof raw !== "object" || raw === null) return {};
  const v = raw as Record<string, unknown>;
  return {
    fulfillmentType: v.fulfillmentType === "delivery" ? "delivery" : v.fulfillmentType === "pickup" ? "pickup" : undefined,
    areaId: isUuid(v.areaId) ? v.areaId : null,
    addressText: str(v.addressText),
    paymentMethod: str(v.paymentMethod, 32),
    paymentReference: str(v.paymentReference, 64),
  };
}

export function sanitizeSource(raw: unknown): MissedSource {
  if (typeof raw !== "object" || raw === null) return {};
  const v = raw as Record<string, unknown>;
  return {
    locale: v.locale === "ar" ? "ar" : v.locale === "en" ? "en" : undefined,
    path: str(v.path, 200) ?? undefined,
    referrerHost: str(v.referrerHost, 200),
  };
}

export function hashRestoreToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Captures one client address may make in an hour across every store (review fix). */
export const PLATFORM_CAPTURES_PER_ADDRESS_HOURLY = 60;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Per address (in this store and, through the platform ledger, across all),
 * per phone, and per store. Past the store's daily cap a capture is still
 * kept when its address has not captured in this store today, so a flood
 * from a few addresses cannot crowd out every genuine shopper (review fix).
 */
async function withinCaptureLimits(tx: Tx, tenantId: string, ip: string | null, key: string, now: Date): Promise<boolean> {
  await lockRateLimits(tx, tenantId);
  const byPhone: RateSubject = { tenantId, kind: "missed_order_capture", ip, target: key, customerId: null, now };
  const byStore: RateSubject = { tenantId, kind: "missed_order_store", ip: null, target: STORE_CAPTURE_TARGET, customerId: null, now };
  if (!(await isWithinLimits(tx, byPhone, RATE_RULES.missed_order_capture))) return false;
  if (!(await isWithinLimits(tx, byStore, RATE_RULES.missed_order_store))) {
    const newToday = ip !== null && await isWithinLimits(tx, byPhone, [{ by: "ip", windowMs: DAY, max: 1 }]);
    if (!newToday) return false;
  }
  if (ip !== null && !(await claimPlatformSlot("missed_capture_ip", ip, { windowMs: HOUR, max: PLATFORM_CAPTURES_PER_ADDRESS_HOURLY }, now, tx))) {
    return false;
  }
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
  const phone = normalizePhone(input.phone);
  const key = phoneKey(phone);
  const day = localDateKey(now, tenant?.timezone ?? "Africa/Cairo");
  // Captured answers judged by the store's current field rules (review fix).
  const loose = sanitizeFormValues(input.formValues);
  const raw = (typeof input.formValues === "object" && input.formValues !== null ? input.formValues : {}) as Record<string, unknown>;
  const judged = sanitizeCapturedAnswers(await getCheckoutFieldsForCountry(tenantId, country), { answers: raw.answers, notes: raw.notes }, country);
  const formValues: MissedFormValues = { ...loose, answers: judged.answers, notes: judged.notes };
  const source = sanitizeSource(input.source);
  // A request refused as automated never records consent (G6 review fix):
  // nobody can be signed up for a WhatsApp message by a script.
  const consent = input.whatsappConsent === true && input.reason !== "bot_suspected";
  const delay = (await getTenantSettings(tenantId)).missedOrderFollowUpMinutes ?? DEFAULT_FOLLOW_UP_MINUTES;

  const timeZone = tenant?.timezone ?? "Africa/Cairo";
  return withTenant(tenantId, async (tx): Promise<CaptureMissedOrderResult> => {
    if (!(await withinCaptureLimits(tx, tenantId, input.ip, key, now))) return { status: "skipped", reason: "rate_limited" };
    // A shopper who ordered today is not a missed order (review fix). Under
    // the same lock the placement takes, so the two cannot interleave.
    await lockShopperPhone(tx, tenantId, key);
    // A refusal by the store's own protection rules (G6, #236) is kept even
    // then: a per-phone limit refusal means the phone did order today.
    if (!isProtectionRefusal(input.reason) && await orderedToday(tx, key, day, timeZone)) return { status: "skipped", reason: "ordered" };
    let branchId: string | null = null;
    if (isUuid(input.branchId)) {
      const [b] = await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId)).limit(1);
      branchId = b?.id ?? null;
    }
    // Names and prices from the catalogue, never from the page (review fix).
    const cart = await cartFromCatalogue(tx, branchId, input.cart);
    if (cart.length === 0) return { status: "skipped", reason: "empty_cart" };
    // The area's name is the store's, looked up by id — never the page's text.
    if (formValues.areaId && branchId) {
      const [area] = await tx.select({ nameEn: deliveryAreas.nameEn }).from(deliveryAreas)
        .where(and(eq(deliveryAreas.id, formValues.areaId), eq(deliveryAreas.branchId, branchId))).limit(1);
      formValues.areaName = area?.nameEn ?? null;
      if (!area) formValues.areaId = null;
    } else {
      formValues.areaName = null;
    }
    const values = {
      branchId, customerName: str(input.customerName, 120), phone, cart, formValues, source,
      reason: input.reason, reasonDetail: str(input.reasonDetail, 64), sessionId: input.sessionId,
      customerId: isUuid(input.customerId) ? input.customerId : null, updatedAt: now,
    };
    // Only THIS checkout session's record (review fix): a capture from any
    // other session — someone else who knows the number — never touches it;
    // it gets a record of its own. Consent is this session's current tick,
    // never merged in from another request.
    const consentFields = consent
      ? { whatsappConsent: true, consentSessionId: input.sessionId }
      : { whatsappConsent: false, consentSessionId: null, followUpDueAt: null };
    const [open] = await tx.select().from(missedOrders)
      .where(and(
        eq(missedOrders.phoneKey, key), eq(missedOrders.captureDay, day), eq(missedOrders.status, "open"),
        eq(missedOrders.sessionId, input.sessionId),
      ))
      .limit(1).for("update");
    if (open) {
      // A refusal by the store's protection rules stays one (G6 review fix):
      // a later page snapshot from the same session never relabels it into
      // something a follow-up could be sent for.
      const reason = isProtectionRefusal(open.reason) && !isProtectionRefusal(input.reason) ? open.reason : input.reason;
      await tx.update(missedOrders).set({
        ...values, reason, ...consentFields,
        ...(consent && !open.followUpDueAt ? { followUpDueAt: new Date(now.getTime() + delay * 60_000) } : {}),
      }).where(eq(missedOrders.id, open.id));
      return { status: "updated", id: open.id };
    }
    const [row] = await tx.insert(missedOrders).values({
      tenantId, ...values, phoneKey: key, captureDay: day, ...consentFields,
      followUpDueAt: consent ? new Date(now.getTime() + delay * 60_000) : null, createdAt: now,
    }).returning({ id: missedOrders.id });
    return { status: "captured", id: row.id };
  });
}

/**
 * Serialises, for one store and one shopper's phone, a capture against an
 * order being placed (review fix): whichever commits second sees the other.
 */
export async function lockShopperPhone(tx: Tx, tenantId: string, key: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`missed_order_phone:${tenantId}:${key}`}, 0))`);
}

/** Whether this store took an order from this phone on this store-local day. */
async function orderedToday(tx: Tx, key: string, day: string, timeZone: string): Promise<boolean> {
  const candidates = await tx.select({ phone: orders.customerPhone }).from(orders).where(and(
    sql`(${orders.placedAt} AT TIME ZONE ${timeZone})::date = ${day}::date`,
    like(orders.customerPhone, `%${key.slice(-8)}`),
  )).limit(50);
  return candidates.some((o) => phoneKey(o.phone) === key);
}

/**
 * After an order is placed from the storefront (spec §2, review fix): every
 * open record of this store for the order's phone on that store-local day is
 * deleted, whichever checkout session wrote it — the shopper did order — and
 * so are this checkout session's own records from any day. A record restored
 * through a cart link becomes `converted` (and loses its personal data).
 *
 * The deletion is not itself an audit event: it only withdraws what anonymous
 * captures wrote. The conversion is audited.
 */
export async function resolveMissedOnPlacement(
  tx: Tx, tenantId: string,
  input: { orderId: string; phone: string; timeZone: string; sessionId?: string | null; restoreToken?: string | null; now?: Date },
): Promise<{ cleared: number; convertedId: string | null }> {
  const now = input.now ?? new Date();
  const key = phoneKey(normalizePhone(input.phone));
  if (key) await lockShopperPhone(tx, tenantId, key);
  let convertedId: string | null = null;
  if (input.restoreToken) {
    const [link] = await tx.select({ missedOrderId: missedOrderRestoreLinks.missedOrderId }).from(missedOrderRestoreLinks)
      .where(and(eq(missedOrderRestoreLinks.tokenHash, hashRestoreToken(input.restoreToken)), gt(missedOrderRestoreLinks.expiresAt, now)))
      .limit(1);
    const [row] = link ? await tx.update(missedOrders)
      .set({ status: "converted", convertedOrderId: input.orderId, convertedAt: now, updatedAt: now, ...SCRUBBED })
      .where(and(eq(missedOrders.id, link.missedOrderId), inArray(missedOrders.status, ["open", "followed_up"])))
      .returning({ id: missedOrders.id }) : [];
    convertedId = row?.id ?? null;
    if (row) {
      await tx.delete(missedOrderRestoreLinks).where(eq(missedOrderRestoreLinks.missedOrderId, row.id));
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action: "missed_order.converted", entityType: "missed_order", entityId: row.id,
        summary: "Missed order recovered: the shopper ordered from the cart link",
        metadata: { orderId: input.orderId, via: "restore_link" }, actorType: "customer",
      }, tx);
    }
  }
  const sameShopperToday = key ? and(eq(missedOrders.phoneKey, key), eq(missedOrders.captureDay, localDateKey(now, input.timeZone))) : undefined;
  const sameSession = input.sessionId ? eq(missedOrders.sessionId, input.sessionId) : undefined;
  const which = sameShopperToday && sameSession ? or(sameShopperToday, sameSession) : (sameShopperToday ?? sameSession);
  if (!which) return { cleared: 0, convertedId };
  const gone = await tx.delete(missedOrders).where(and(which, eq(missedOrders.status, "open"))).returning({ id: missedOrders.id });
  return { cleared: gone.length, convertedId };
}

type PlacementInput = Omit<Parameters<typeof resolveMissedOnPlacement>[2], "orderId">;

/**
 * The storefront order's `onPlaced` hook: resolves the shopper's missed
 * orders on the ORDER'S OWN transaction, inside a savepoint — a failure here
 * is logged and rolled back alone, and can never cost the shopper the order.
 */
export function missedOrderOnPlaced(
  tenantId: string, input: PlacementInput,
  resolve: (sp: Tx, tenantId: string, input: Parameters<typeof resolveMissedOnPlacement>[2]) => Promise<unknown> = resolveMissedOnPlacement,
): (tx: Tx, placed: { orderId: string }) => Promise<void> {
  return async (tx, placed) => {
    try {
      await tx.transaction((sp) => resolve(sp, tenantId, { ...input, orderId: placed.orderId }) as Promise<unknown>);
    } catch (e) {
      console.error("missed order resolution failed", { tenantId, error: e });
    }
  };
}
