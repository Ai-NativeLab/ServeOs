import { and, count, desc, eq, gte, ilike, inArray, lt, or, type SQL } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { placeOrder, type PlaceOrderResult } from "@/server/ordering/service";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { phoneSearchFragments } from "@/lib/phone";
import { missedOrders, type MissedOrder, type MissedOrderReason, type MissedOrderStatus } from "./schema";
import { MissedOrderNotFoundError, MissedOrderStateError } from "./errors";

export const MISSED_PAGE_SIZE = 50;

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
  const lines = row.cart.flatMap((l, i) => {
    const q = Math.floor(Number(input.quantities[i] ?? l.quantity));
    if (!Number.isFinite(q) || q < 1) return [];
    return [{ productId: l.productId, variantId: l.variantId, quantity: Math.min(q, 999), selectedOptionIds: l.selectedOptionIds, dimensions: l.dimensions }];
  });
  return placeOrder(tenantId, {
    branchId: row.branchId,
    channel: "web",
    fulfillmentType: input.fulfillmentType,
    customerName: input.customerName.trim() || row.customerName || "",
    customerPhone: row.phone,
    notes: input.notes ?? row.formValues.notes ?? undefined,
    areaId: input.fulfillmentType === "delivery" ? (input.areaId ?? undefined) : undefined,
    addressText: input.fulfillmentType === "delivery" ? (input.addressText ?? undefined) : undefined,
    checkoutAnswers: row.formValues.answers ?? [],
    locale: row.source.locale,
    lines,
    now: input.now,
    audit: { fingerprint: audit.fingerprint, actorUserId: audit.actorUserId ?? null, actorType: "user" },
    onPlaced: async (tx, placed) => {
      const [done] = await tx.update(missedOrders)
        .set({ status: "converted", convertedOrderId: placed.orderId, convertedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(missedOrders.id, id), inArray(missedOrders.status, ACTIONABLE)))
        .returning({ id: missedOrders.id });
      // Converted by someone else meanwhile: roll the order back rather than make two.
      if (!done) throw new MissedOrderStateError();
      await recordAuditEvent(auditCtx(tenantId, row.branchId, audit), {
        action: "missed_order.converted", entityType: "missed_order", entityId: id,
        summary: `Missed order converted to order #${placed.orderNumber}`,
        metadata: { orderId: placed.orderId, orderNumber: placed.orderNumber, via: "dashboard", roleKey: audit.roleKey ?? null },
        actorType: audit.actorType,
      }, tx);
    },
  });
}

