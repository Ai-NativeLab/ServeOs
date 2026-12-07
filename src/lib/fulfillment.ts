/** Client-safe fulfilment wording for the merchant dashboard (English-only, like the rest of it). */
export type FulfillmentKind = "pickup" | "delivery" | "shipping";

const LABEL: Record<FulfillmentKind, string> = { pickup: "Pickup", delivery: "Delivery", shipping: "Shipping" };

export function fulfillmentLabel(type: FulfillmentKind): string {
  return LABEL[type] ?? type;
}

const STATUS_ACTION: Record<string, string> = {
  confirmed: "Confirm", preparing: "Start preparing", ready: "Mark ready",
  out_for_delivery: "Out for delivery", completed: "Complete",
  cancelled: "Cancel order", rejected: "Reject order",
};

/**
 * The button that moves an order to `to`. A shipped order (S1) uses
 * out_for_delivery for "handed to the courier" until courier states arrive
 * with S6, so its button says so.
 */
export function transitionLabel(to: string, fulfillment: FulfillmentKind): string {
  if (to === "out_for_delivery" && fulfillment === "shipping") return "Mark shipped";
  return STATUS_ACTION[to] ?? to.replace(/_/g, " ");
}
