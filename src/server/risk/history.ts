import { and, inArray, ne, sql, type SQL } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { phoneKey, phoneKeySpellings } from "@/lib/phone";
import { orders, type OrderStatus } from "@/server/ordering/schema";

/**
 * A shopper's history at ONE store, beside each order on the dashboard
 * (G6, #236, spec §7). Nothing here reads or writes across stores.
 *
 * "Refused" is the SHOPPER's refusal only (review fix): an order cancelled
 * after it had been confirmed, with the reason that the shopper refused it
 * (`CUSTOMER_REFUSED_REASON`, the order page's "Customer refused"). A store
 * rejection, or a cancellation for the store's own reasons, is "cancelled" —
 * it says nothing about the shopper. Courier returns are not on this base;
 * they arrive with the courier package (S6) through `courierReturnedSql`.
 *
 * Ready for the shared delivery score (spec §8) without collecting anything
 * cross-tenant: history keys by `phoneKey` (what that score's salted hash will
 * be taken over) and each order is classified with `classifyOrderOutcome`, in
 * the programme spec §6.5 vocabulary (delivered, refused, cancelled).
 */

export type OrderOutcome = "delivered" | "refused" | "cancelled" | "open";
export type HistoryBand = "new" | "good" | "mixed" | "poor";

export type CustomerHistory = {
  /** Past orders from this phone at this store (the viewed order excluded). */
  placed: number;
  completed: number;
  refused: number;
  /** Cancelled or rejected without the shopper refusing it: while still pending, or by the store. */
  cancelled: number;
  /** Not finished yet. */
  open: number;
  band: HistoryBand;
};

/** The cancel reason the order page records when the shopper refused a confirmed order. */
export const CUSTOMER_REFUSED_REASON = "customer_refused";
/** Cancel reasons that are the shopper's own decision. */
const SHOPPER_REFUSAL_REASONS = [CUSTOMER_REFUSED_REASON, "cancelled_by_customer"];

/**
 * HOOK for the courier package (S6): true for an order whose delivery the
 * courier returned (the shopper refused it at the door). That package replaces
 * this with its own condition on `orderId`; until then no order is a return.
 */
export function courierReturnedSql(orderId: SQL): SQL {
  void orderId;
  return sql`false`;
}

export function classifyOrderOutcome(o: { status: OrderStatus; refusedByShopper: boolean }): OrderOutcome {
  if (o.status === "completed") return "delivered";
  if (o.status === "cancelled" || o.status === "rejected") return o.refusedByShopper ? "refused" : "cancelled";
  return "open";
}

/** The band from decided orders (completed + refused): new, then ≥ 80 % good, ≥ 50 % mixed, else poor. */
export function historyBand(completed: number, refused: number): HistoryBand {
  const decided = completed + refused;
  if (decided === 0) return "new";
  const rate = completed / decided;
  if (rate >= 0.8) return "good";
  if (rate >= 0.5) return "mixed";
  return "poor";
}

/**
 * The history rows, as a query (so its plan can be checked): orders served by
 * `orders_tenant_phone_placed` through the number's spellings (with
 * `customer_phone_key() = key` as the exact check), the refusal subquery by
 * `order_status_events_order` (review fix).
 */
export function customerHistoryQuery(tx: Tx, key: string, excludeOrderId?: string) {
  return tx.select({
    status: orders.status,
    // Qualified by hand: inside a one-table select Drizzle renders a column
    // unqualified, which the subquery would resolve to its own `e.id`.
    refusedByShopper: sql<boolean>`(exists (
      select 1 from order_status_events e
      where e.order_id = "orders"."id" and e.to_status = 'cancelled'
        and e.from_status is not null and e.from_status <> 'pending'
        and e.reason in (${sql.join(SHOPPER_REFUSAL_REASONS.map((r) => sql`${r}`), sql`, `)})
    ) or ${courierReturnedSql(sql`"orders"."id"`)})`,
  }).from(orders).where(and(
    inArray(orders.customerPhone, phoneKeySpellings(key)),
    sql`customer_phone_key(${orders.customerPhone}) = ${key}`,
    ne(orders.channel, "pos"),
    excludeOrderId ? ne(orders.id, excludeOrderId) : undefined,
  ));
}

export async function customerHistory(
  tenantId: string, phone: string, opts: { excludeOrderId?: string } = {},
): Promise<CustomerHistory> {
  const key = phoneKey(phone);
  const counts = { placed: 0, completed: 0, refused: 0, cancelled: 0, open: 0 };
  if (!key) return { ...counts, band: "new" };
  const rows = await withTenant(tenantId, (tx) => customerHistoryQuery(tx, key, opts.excludeOrderId));
  for (const r of rows) {
    counts.placed++;
    const outcome = classifyOrderOutcome(r);
    if (outcome === "delivered") counts.completed++;
    else if (outcome === "refused") counts.refused++;
    else if (outcome === "cancelled") counts.cancelled++;
    else counts.open++;
  }
  return { ...counts, band: historyBand(counts.completed, counts.refused) };
}
