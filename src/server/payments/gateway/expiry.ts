import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { expireOverdueOnlineOrders, expireUnpaidOnlineOrder, isAwaitingOnlinePayment } from "@/server/ordering/service";
import type { Order } from "@/server/ordering/schema";

/**
 * When unpaid online orders expire (addendum §A5). An order expires only once
 * its deadline has passed AND no payment attempt for it may still be landing —
 * an attempt's gateway window plus `PAYMENT_GRACE_MS` (`./timing`), checked in
 * `expireUnpaidOnlineOrder` under the order's row lock. Two triggers:
 *   1. the payments worker's sweep (`sweepExpiredOnlinePayments`, behind
 *      `/api/payments/worker`, every 15 minutes) — the one that releases stock;
 *   2. the order's OWN page and status poll (`expireIfOverdue`), so its shopper
 *      sees "expired" as soon as it is true — and never before.
 * Another shopper's checkout is deliberately NOT a trigger (#49 review): it ran
 * the deadline check from requests that had nothing to do with the order.
 */
export async function expireIfOverdue(tenantId: string, order: Pick<Order, "id" | "paymentMethod" | "paymentStatus" | "status" | "paymentDueAt">, now = new Date()): Promise<boolean> {
  if (!isAwaitingOnlinePayment(order) || order.status !== "pending" || !order.paymentDueAt || order.paymentDueAt.getTime() > now.getTime()) return false;
  return expireUnpaidOnlineOrder(tenantId, order.id, now);
}

export async function sweepExpiredOnlinePayments(now = new Date()): Promise<{ tenants: number; expired: number }> {
  // `tenants` is the control table: readable without a tenant context.
  const all = await db.select({ id: tenants.id }).from(tenants);
  let expired = 0;
  for (const t of all) expired += await expireOverdueOnlineOrders(t.id, now);
  return { tenants: all.length, expired };
}
