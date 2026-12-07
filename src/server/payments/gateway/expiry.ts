import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { expireOverdueOnlineOrders, expireUnpaidOnlineOrder, isAwaitingOnlinePayment } from "@/server/ordering/service";
import type { Order } from "@/server/ordering/schema";

/**
 * When unpaid online orders expire (addendum §A5). Three triggers, because the
 * platform's only built-in cron is daily (Vercel Hobby):
 *   1. lazily, whenever the shopper's order page or its status poll reads an
 *      overdue order (`expireIfOverdue`) — the shopper always sees the truth;
 *   2. before every new web order of the same store (`placeOrder`) — stock held
 *      by an abandoned payment is released exactly when someone else wants it;
 *   3. a sweep across stores (`sweepExpiredOnlinePayments`, behind
 *      `/api/payments/worker`) for everything else, e.g. the merchant's view.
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
