import { catalogItemId, type TrackedItem } from "./events";

/**
 * The purchase as BOTH the confirmation page and the server relay describe it,
 * from the same order row — so the two copies carry the same value, currency
 * and items as well as the same event id.
 */
export type PurchaseFacts = { orderId: string; value: number; items: TrackedItem[] };

export function purchaseFromOrder(order: {
  id: string;
  total: string | number;
  items: { productId: string; variantId?: string | null; nameEn: string; quantity: number; lineTotal: string | number }[];
}): PurchaseFacts {
  return {
    orderId: order.id,
    value: Math.round(Number(order.total) * 100) / 100,
    items: order.items.map((it) => ({
      id: catalogItemId(it),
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

const REPORTED_PREFIX = "serveos-purchase-tracked:";
type ReportStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

/**
 * Whether the confirmation page should report this purchase now, marking it
 * reported when it should. Only after advertising consent: an order viewed
 * before the shopper accepts is NOT marked, so accepting later (on this page
 * or a reload) still reports it. Once per order per browser after that; when
 * storage is refused the shared event id deduplicates at the vendor instead.
 */
export function claimPurchaseReport(storage: ReportStorage | null, orderId: string, consent: "granted" | "denied" | null): boolean {
  if (consent !== "granted") return false;
  const key = REPORTED_PREFIX + orderId;
  try {
    if (storage?.getItem(key)) return false;
    storage?.setItem(key, "1");
  } catch {
    // Storage refused (private mode).
  }
  return true;
}
