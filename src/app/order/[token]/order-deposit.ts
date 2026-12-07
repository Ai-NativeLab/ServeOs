import type { Order } from "@/server/ordering/schema";
import { balanceDue } from "@/lib/deposit";

/**
 * #232: what the shopper's order page says about a deposit — the stored
 * deposit, whether it is confirmed, and the balance due on delivery or pickup.
 * Null for every order without a deposit: the page renders as before.
 */
export type OrderDepositView = {
  deposit: string;
  depositPaid: boolean;
  balance: string;
  balanceLabel: "order.balanceOnDelivery" | "order.balanceOnPickup";
  balancePaid: boolean;
};

export function orderDepositView(
  order: Pick<Order, "depositAmount" | "total" | "fulfillmentType" | "paymentStatus" | "status">,
): OrderDepositView | null {
  if (order.depositAmount === null) return null;
  const depositPaid = order.paymentStatus === "partially_paid" || order.paymentStatus === "paid";
  return {
    deposit: order.depositAmount,
    depositPaid,
    balance: balanceDue(order.total, [order.depositAmount]),
    balanceLabel: order.fulfillmentType === "delivery" ? "order.balanceOnDelivery" : "order.balanceOnPickup",
    balancePaid: order.paymentStatus === "paid",
  };
}
