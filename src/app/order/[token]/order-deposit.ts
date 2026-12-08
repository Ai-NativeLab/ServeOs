import type { Order } from "@/server/ordering/schema";
import { balanceDue } from "@/lib/deposit";

/**
 * #232: what the shopper's order page says about a deposit — the stored
 * deposit, whether it is confirmed, and the balance due on delivery or pickup.
 * Null for every order without a deposit: the page renders as before.
 *
 * #232 review: the balance counts every tender received (the deposit and any
 * part-payment at the till), and a cancelled or refunded order never asks for
 * the deposit — it says whether the deposit was refunded or will be.
 */
export type OrderDepositView =
  | {
    deposit: string;
    depositPaid: boolean;
    balance: string;
    balanceLabel: "order.balanceOnDelivery" | "order.balanceOnPickup";
    balancePaid: boolean;
    closedLabel?: undefined;
  }
  | {
    deposit: string;
    /** The order is cancelled or refunded: what happened to the deposit. Nothing is asked for. */
    closedLabel: "order.depositRefunded" | "order.depositToBeRefunded";
    depositPaid?: undefined; balance?: undefined; balanceLabel?: undefined; balancePaid?: undefined;
  };

export function orderDepositView(
  order: Pick<Order, "depositAmount" | "total" | "fulfillmentType" | "paymentStatus" | "status">,
  /** Every tender received on the order (amount strings); omitted, the confirmed deposit alone is counted. */
  tenders: string[] = [],
): OrderDepositView | null {
  if (order.depositAmount === null) return null;
  const nothingTaken = order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification";
  if (order.paymentStatus === "refunded") return { deposit: order.depositAmount, closedLabel: "order.depositRefunded" };
  if (order.status === "cancelled" || order.status === "rejected") {
    return nothingTaken ? null : { deposit: order.depositAmount, closedLabel: "order.depositToBeRefunded" };
  }
  const depositPaid = !nothingTaken;
  const balance = balanceDue(order.total, depositPaid && tenders.length > 0 ? tenders : [order.depositAmount]);
  return {
    deposit: order.depositAmount,
    depositPaid,
    balance,
    balanceLabel: order.fulfillmentType === "delivery" ? "order.balanceOnDelivery" : "order.balanceOnPickup",
    balancePaid: order.paymentStatus === "paid" || (depositPaid && Number(balance) === 0),
  };
}
