import { randomBytes } from "node:crypto";
import { and, count, desc, eq, gt, gte, ilike, inArray, isNotNull, lt, ne, or, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { withTenant } from "@/db/with-tenant";
import { placeOrder, type PlaceOrderResult } from "@/server/ordering/service";
import { orders, paymentMethodEnum } from "@/server/ordering/schema";
import { isMethodEnabled } from "@/server/payments/offline/methods";
import { customers } from "@/server/customers/schema";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { phoneSearchFragments } from "@/lib/phone";
import { missedOrders, missedOrderRestoreLinks, type MissedOrder, type MissedOrderReason, type MissedOrderStatus } from "./schema";
import { hashRestoreToken, SCRUBBED } from "./capture";
import { getTenantById } from "@/server/tenancy";
import { getCheckoutFieldsForCountry } from "@/server/checkout-config";
import { sanitizeCapturedAnswers } from "@/lib/checkout-fields";
import { MissedOrderNotFoundError, MissedOrderStateError } from "./errors";

export const MISSED_PAGE_SIZE = 50;
/** Spec §6: records not converted are deleted this long after capture. */
export const MISSED_ORDER_RETENTION_DAYS = 30;
const RESTORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function auditCtx(tenantId: string, branchId: string | null, audit?: AuditActorInput) {
  return { tenantId, branchId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

export type ListMissedOrdersOpts = {
  q?: string; status?: MissedOrderStatus; reason?: MissedOrderReason; from?: Date; to?: Date; page?: number;
};

/** The dashboard list (spec §3): newest first, searchable by name or phone. */
export async function listMissedOrders(tenantId: string, opts: ListMissedOrdersOpts = {}) {
  const conds: SQL[] = [];
  if (opts.status) conds.push(eq(missedOrders.status, opts.status));
  if (opts.reason) conds.push(eq(missedOrders.reason, opts.reason));
  if (opts.from) conds.push(gte(missedOrders.createdAt, opts.from));
  if (opts.to) conds.push(lt(missedOrders.createdAt, opts.to));
  const q = opts.q?.trim();
  if (q) {
    const byName = ilike(missedOrders.customerName, `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    const frags = phoneSearchFragments(q);
    const byPhone = frags.map((f) => ilike(missedOrders.phoneKey, `%${f}%`));
    conds.push(or(byName, ...byPhone)!);
  }
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const where = conds.length > 0 ? and(...conds) : undefined;
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(missedOrders).where(where)
      .orderBy(desc(missedOrders.createdAt)).limit(MISSED_PAGE_SIZE).offset((page - 1) * MISSED_PAGE_SIZE);
    const [{ n }] = await tx.select({ n: count() }).from(missedOrders).where(where);
    return { rows, total: Number(n), page };
  });
}

export async function getMissedOrder(tenantId: string, id: string): Promise<MissedOrder> {
  const [row] = await withTenant(tenantId, (tx) => tx.select().from(missedOrders).where(eq(missedOrders.id, id)).limit(1));
  if (!row) throw new MissedOrderNotFoundError();
  return row;
}

const ACTIONABLE: MissedOrderStatus[] = ["open", "followed_up"];

export async function dismissMissedOrder(tenantId: string, id: string, audit?: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(missedOrders).set({ status: "dismissed", updatedAt: new Date() })
      .where(and(eq(missedOrders.id, id), inArray(missedOrders.status, ACTIONABLE)))
      .returning();
    if (!row) throw new MissedOrderStateError();
    await recordAuditEvent(auditCtx(tenantId, row.branchId, audit), {
      action: "missed_order.dismissed", entityType: "missed_order", entityId: id,
      summary: "Missed order dismissed", metadata: { roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
    }, tx);
  });
}

export type ConvertMissedOrderInput = {
  /** Index-aligned with the record's cart; 0 removes the line. */
  quantities: number[];
  fulfillmentType: "pickup" | "delivery";
  areaId?: string | null;
  addressText?: string | null;
  customerName: string;
  notes?: string | null;
  now?: Date;
};

/**
 * One-click convert (spec §3): the merchant's adjusted cart goes through
 * `placeOrder` exactly like a shopper's — stock, prices, the delivery fee and
 * automatic offers are recomputed there, and a refusal changes nothing. The
 * record becomes `converted` on the SAME transaction as the order.
 */
export async function convertMissedOrder(
  tenantId: string, id: string, input: ConvertMissedOrderInput, audit: AuditActorInput,
): Promise<PlaceOrderResult> {
  const row = await getMissedOrder(tenantId, id);
  if (!ACTIONABLE.includes(row.status)) throw new MissedOrderStateError();
  if (!row.branchId) throw new MissedOrderStateError("The branch this cart was for no longer exists");
  if (!row.phone) throw new MissedOrderStateError();
  const lines = row.cart.flatMap((l, i) => {
    const q = Math.floor(Number(input.quantities[i] ?? l.quantity));
    if (!Number.isFinite(q) || q < 1) return [];
    return [{ productId: l.productId, variantId: l.variantId, quantity: Math.min(q, 999), selectedOptionIds: l.selectedOptionIds, dimensions: l.dimensions }];
  });
  // The captured answers and notes, judged by the store's fields as they are NOW (review fix).
  const country = (await getTenantById(tenantId))?.country ?? "EG";
  const judged = sanitizeCapturedAnswers(
    await getCheckoutFieldsForCountry(tenantId, country),
    { answers: row.formValues.answers, notes: input.notes ?? row.formValues.notes }, country,
  );
  // The shopper's own choices, where still valid (review fix): a transfer
  // method the store still accepts and for which a reference was captured,
  // else cash; the signed-in account while it is still active, else a guest.
  const method = paymentMethodEnum.enumValues.find((m) => m === row.formValues.paymentMethod) ?? "cash";
  const reference = row.formValues.paymentReference?.trim() || null;
  const keepMethod = method !== "cash" && reference !== null && await isMethodEnabled(tenantId, method);
  const [account] = row.customerId
    ? await withTenant(tenantId, (tx) => tx.select({ id: customers.id }).from(customers)
      .where(and(eq(customers.id, row.customerId!), eq(customers.status, "active"))).limit(1))
    : [];
  return placeOrder(tenantId, {
    branchId: row.branchId,
    paymentMethod: keepMethod ? method : "cash",
    paymentReference: keepMethod ? reference! : undefined,
    customerId: account?.id,
    channel: "web",
    fulfillmentType: input.fulfillmentType,
    customerName: input.customerName.trim() || row.customerName || "",
    customerPhone: row.phone!,
    notes: judged.notes ?? undefined,
    areaId: input.fulfillmentType === "delivery" ? (input.areaId ?? undefined) : undefined,
    addressText: input.fulfillmentType === "delivery" ? (input.addressText ?? undefined) : undefined,
    checkoutAnswers: judged.answers,
    locale: row.source.locale,
    lines,
    now: input.now,
    audit: { fingerprint: audit.fingerprint, actorUserId: audit.actorUserId ?? null, actorType: "user" },
    onPlaced: async (tx, placed) => {
      const [done] = await tx.update(missedOrders)
        // Only the order link and the status stay; the personal data and cart go (review fix).
        .set({ status: "converted", convertedOrderId: placed.orderId, convertedAt: new Date(), updatedAt: new Date(), ...SCRUBBED })
        .where(and(eq(missedOrders.id, id), inArray(missedOrders.status, ACTIONABLE)))
        .returning({ id: missedOrders.id });
      // Converted by someone else meanwhile: roll the order back rather than make two.
      if (!done) throw new MissedOrderStateError();
      await tx.delete(missedOrderRestoreLinks).where(eq(missedOrderRestoreLinks.missedOrderId, id));
      await recordAuditEvent(auditCtx(tenantId, row.branchId, audit), {
        action: "missed_order.converted", entityType: "missed_order", entityId: id,
        summary: `Missed order converted to order #${placed.orderNumber}`,
        metadata: { orderId: placed.orderId, orderNumber: placed.orderNumber, via: "dashboard", roleKey: audit.roleKey ?? null },
        actorType: audit.actorType,
      }, tx);
    },
  });
}

/**
 * A link that refills this cart on the storefront (spec §5) — for the
 * follow-up message, and for the merchant to send by hand. Valid 7 days, until
 * the record is converted; only its hash is stored. Each link is its own row,
 * so a new one never invalidates a link already sent (review fix). Audited.
 */
export async function createRestoreLinkToken(tenantId: string, id: string, audit?: AuditActorInput, now = new Date()): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.select({ id: missedOrders.id, branchId: missedOrders.branchId }).from(missedOrders)
      .where(and(eq(missedOrders.id, id), inArray(missedOrders.status, ACTIONABLE))).limit(1).for("update");
    if (!row) throw new MissedOrderStateError();
    await tx.insert(missedOrderRestoreLinks).values({
      tenantId, missedOrderId: id, tokenHash: hashRestoreToken(token), expiresAt: new Date(now.getTime() + RESTORE_TTL_MS), createdAt: now,
    });
    await tx.update(missedOrders).set({ updatedAt: now }).where(eq(missedOrders.id, id));
    await recordAuditEvent(auditCtx(tenantId, row.branchId, audit), {
      action: "missed_order.restore_link_created", entityType: "missed_order", entityId: id,
      summary: "Cart restore link created", metadata: { roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "system",
    }, tx);
  });
  return token;
}

/** What the restore page needs; null when the token is unknown, expired or its record already converted. */
export async function findByRestoreToken(tenantId: string, token: string, now = new Date()): Promise<MissedOrder | null> {
  const [row] = await withTenant(tenantId, (tx) => tx.select({ m: missedOrders }).from(missedOrderRestoreLinks)
    .innerJoin(missedOrders, eq(missedOrders.id, missedOrderRestoreLinks.missedOrderId))
    .where(and(
      eq(missedOrderRestoreLinks.tokenHash, hashRestoreToken(token)),
      gt(missedOrderRestoreLinks.expiresAt, now),
      inArray(missedOrders.status, ACTIONABLE),
    )).limit(1));
  return row?.m ?? null;
}

/** Spec §4: conversion with and without recovered missed orders, last 30 days, web. */
export async function missedOrderFunnel(tenantId: string, now = new Date(), days = 30) {
  const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return withTenant(tenantId, async (tx) => {
    const [{ webOrders }] = await tx.select({ webOrders: count() }).from(orders)
      .where(and(eq(orders.channel, "web"), gte(orders.placedAt, since)));
    const [{ captured }] = await tx.select({ captured: count() }).from(missedOrders).where(gte(missedOrders.createdAt, since));
    const [{ recovered }] = await tx.select({ recovered: count() }).from(missedOrders)
      .where(and(eq(missedOrders.status, "converted"), isNotNull(missedOrders.convertedOrderId), gte(missedOrders.convertedAt, since)));
    const organic = Math.max(0, Number(webOrders) - Number(recovered));
    const attempts = organic + Number(captured);
    const rate = (n: number) => (attempts === 0 ? null : Math.round((n / attempts) * 1000) / 10);
    return {
      days, organic, recovered: Number(recovered), captured: Number(captured), attempts,
      withoutRecovery: rate(organic), withRecovery: rate(organic + Number(recovered)),
    };
  });
}

/**
 * Spec §6: deletes every record not converted, 30 days after capture, store by
 * store (FORCE RLS). One audit summary per store that lost something.
 */
export async function purgeMissedOrders(now = new Date()): Promise<{ deleted: number }> {
  const before = new Date(now.getTime() - MISSED_ORDER_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  let deleted = 0;
  const stores = await db.select({ id: tenants.id }).from(tenants);
  for (const store of stores) {
    deleted += await withTenant(store.id, async (tx) => {
      const gone = await tx.delete(missedOrders)
        .where(and(lt(missedOrders.createdAt, before), ne(missedOrders.status, "converted")))
        .returning({ id: missedOrders.id });
      if (gone.length > 0) {
        await recordAuditEvent({ tenantId: store.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "missed_order.purged", entityType: "missed_order", entityId: "retention",
          summary: `Deleted ${gone.length} missed order(s) older than ${MISSED_ORDER_RETENTION_DAYS} days`,
          metadata: { count: gone.length, retentionDays: MISSED_ORDER_RETENTION_DAYS }, actorType: "system",
        }, tx);
      }
      return gone.length;
    });
  }
  return { deleted };
}
