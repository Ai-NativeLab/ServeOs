import type { TrackedItem } from "./events";

/**
 * The purchase as BOTH the confirmation page and the server relay describe it,
 * from the same order row — so the two copies carry the same value, currency
 * and items as well as the same event id.
 */
export type PurchaseFacts = { orderId: string; value: number; items: TrackedItem[] };

export function purchaseFromOrder(order: {
  id: string;
  total: string | number;
  items: { productId: string; nameEn: string; quantity: number; lineTotal: string | number }[];
}): PurchaseFacts {
  return {
    orderId: order.id,
    value: Math.round(Number(order.total) * 100) / 100,
    items: order.items.map((it) => ({
      id: it.productId,
      name: it.nameEn,
      price: it.quantity > 0 ? Math.round((Number(it.lineTotal) / it.quantity) * 100) / 100 : 0,
      quantity: it.quantity,
    })),
  };
}

/**
 * Whether the confirmation page reports a purchase (D9): only web orders, and
 * with the `completed` trigger only once the order is completed — before
 * that it is not a purchase yet, and the server sends it on completion.
 */
export function browserSendsPurchase(order: { channel: string; status: string }, trigger: "placed" | "completed"): boolean {
  if (order.channel !== "web") return false;
  if (order.status === "cancelled" || order.status === "rejected") return false;
  return trigger === "placed" || order.status === "completed";
}
