import { and, ne, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { phoneKey } from "@/lib/phone";
import { orders, type OrderStatus } from "@/server/ordering/schema";

/**
 * A shopper's history at ONE store, beside each order on the dashboard
 * (G6, #236, spec §7). Nothing here reads or writes across stores.
 *
 * "Refused" from the data this base has: an order the store rejected, or one
 * cancelled after it had been confirmed. Courier returns are not on this base;
 * they arrive with the courier package (S6) and will count as refused then.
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
  /** Cancelled while still pending, by the shopper or the store. */
  cancelled: number;
  /** Not finished yet. */
  open: number;
  band: HistoryBand;
};

export function classifyOrderOutcome(o: { status: OrderStatus; cancelledAfterConfirmation: boolean }): OrderOutcome {
  if (o.status === "completed") return "delivered";
  if (o.status === "rejected") return "refused";
  if (o.status === "cancelled") return o.cancelledAfterConfirmation ? "refused" : "cancelled";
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

export async function customerHistory(
  tenantId: string, phone: string, opts: { excludeOrderId?: string } = {},
): Promise<CustomerHistory> {
  const key = phoneKey(phone);
  const counts = { placed: 0, completed: 0, refused: 0, cancelled: 0, open: 0 };
  if (!key) return { ...counts, band: "new" };
  const rows = await withTenant(tenantId, (tx) => tx.select({
    status: orders.status,
    // Qualified by hand: inside a one-table select Drizzle renders a column
    // unqualified, which the subquery would resolve to its own `e.id`.
    cancelledAfterConfirmation: sql<boolean>`exists (
      select 1 from order_status_events e
      where e.order_id = "orders"."id" and e.to_status = 'cancelled'
        and e.from_status is not null and e.from_status <> 'pending'
    )`,
  }).from(orders).where(and(
    sql`customer_phone_key(${orders.customerPhone}) = ${key}`,
    ne(orders.channel, "pos"),
    opts.excludeOrderId ? ne(orders.id, opts.excludeOrderId) : undefined,
  )));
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
