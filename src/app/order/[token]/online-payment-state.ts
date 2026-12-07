import type { Order } from "@/server/ordering/schema";

/**
 * Where an online (card/wallet) order's payment stands, for the shopper (#49).
 * `null` for every other order: the panel does not render and nothing changes.
 *
 * The browser redirect from Paymob is NEVER read for this: Paymob documents that
 * the redirect must not be used to update an order. Only the order row — which
 * only the verified webhook can mark paid — decides.
 */
export type OnlinePaymentState = "awaiting" | "paid" | "expired" | "closed";

export function onlinePaymentState(
  order: Pick<Order, "paymentMethod" | "paymentStatus" | "status" | "cancelReason">,
): OnlinePaymentState | null {
  if (order.paymentMethod !== "card" && order.paymentMethod !== "wallet") return null;
  if (order.paymentStatus !== "unpaid" && order.paymentStatus !== "pending_verification") return "paid";
  if (order.status === "cancelled" && order.cancelReason === "payment_expired") return "expired";
  if (order.status === "cancelled" || order.status === "rejected") return "closed";
  return "awaiting";
}
