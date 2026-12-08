import type { Order } from "@/server/ordering/schema";
import { amountDueUpFront } from "@/lib/deposit";

/**
 * #232 review: what a payment proof must show — the amount actually due for
 * THAT payment. On a deposit order the shopper transfers the deposit, so the
 * queue shows the deposit (with the order total beside it for context), never
 * the total as if the shopper owed it all.
 */
export function amountToVerify(order: Pick<Order, "depositAmount" | "total">): { due: string; label: string; context: string | null } {
  const due = amountDueUpFront(order);
  if (order.depositAmount === null) return { due, label: "Amount to verify", context: null };
  return { due, label: "Deposit to verify", context: `of order total ${Number(order.total).toFixed(2)}` };
}
