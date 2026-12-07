import type { OrderStatus, FulfillmentType } from "@/server/ordering/schema";
import type { MessageKey } from "@/lib/i18n";

export type OrderStatusMeta = { label: string; badgeClass: string };

const badge = (token: string) =>
  `bg-status-${token}/15 text-status-${token}-fg ring-1 ring-status-${token}/30`;

const MAP: Record<OrderStatus, OrderStatusMeta> = {
  pending: { label: "Pending", badgeClass: badge("pending") },
  confirmed: { label: "Confirmed", badgeClass: badge("confirmed") },
  preparing: { label: "Preparing", badgeClass: badge("preparing") },
  ready: { label: "Ready", badgeClass: badge("ready") },
  out_for_delivery: { label: "Out for delivery", badgeClass: badge("delivery") },
  completed: { label: "Completed", badgeClass: badge("completed") },
  rejected: { label: "Rejected", badgeClass: badge("danger") },
  cancelled: { label: "Cancelled", badgeClass: badge("danger") },
  // S6 courier states — moved by the courier, never by a button.
  awaiting_pickup: { label: "Awaiting courier pickup", badgeClass: badge("ready") },
  in_delivery: { label: "With courier", badgeClass: badge("delivery") },
  delivered: { label: "Delivered", badgeClass: badge("completed") },
  returning: { label: "Returning", badgeClass: badge("danger") },
  returned: { label: "Returned", badgeClass: badge("danger") },
};

export type StatusLabelOverrides = { preparing?: string; ready?: string };

/**
 * `fulfillment` matters for one status: a shipped order (S1) uses
 * out_for_delivery for "handed to the courier" until courier states arrive with
 * S6, so it reads "Shipped". Without it the label is the delivery wording.
 */
export function orderStatusMeta(status: OrderStatus, overrides?: StatusLabelOverrides, fulfillment?: FulfillmentType): OrderStatusMeta {
  const base = MAP[status] ?? { label: String(status), badgeClass: badge("completed") };
  if (status === "out_for_delivery" && fulfillment === "shipping") return { ...base, label: "Shipped" };
  if (status === "preparing" && overrides?.preparing) return { ...base, label: overrides.preparing };
  if (status === "ready" && overrides?.ready) return { ...base, label: overrides.ready };
  return base;
}

const SHOPPER_STATUSES = new Set<string>(Object.keys(MAP));

/**
 * The shopper-facing (`src/lib/i18n`) key for an order's status: "Shipped" /
 * "تم الشحن" for a shipped order that has left the store, otherwise the
 * status's own key. Null for a status the dictionaries do not know.
 */
export function shopperStatusKey(status: string, fulfillment?: string | null): MessageKey | null {
  if (!SHOPPER_STATUSES.has(status)) return null;
  if (status === "out_for_delivery" && fulfillment === "shipping") return "status.shipped";
  return `status.${status}` as MessageKey;
}
