import type { PosFulfillmentType } from "../../electron/preload";

/** A move the queue offers the cashier: the target status and its button. */
export type QueueAction = { to: string; label: string };

const FULFILMENT_LABEL: Record<PosFulfillmentType, string> = {
  pickup: "Pickup", delivery: "Delivery", shipping: "Shipping",
};

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending", confirmed: "Confirmed", preparing: "Preparing",
  ready: "Ready", out_for_delivery: "Out for delivery", completed: "Completed",
  rejected: "Rejected", cancelled: "Cancelled",
  // S6 courier states: shown, never advanced from the till (the courier moves them).
  awaiting_pickup: "Awaiting courier", in_delivery: "With courier", delivered: "Delivered",
  returning: "Returning", returned: "Returned",
};

// Next status offered per current status (POS-manageable flow).
const NEXT: Record<string, QueueAction | undefined> = {
  pending: { to: "confirmed", label: "Accept" },
  confirmed: { to: "preparing", label: "Start preparing" },
  preparing: { to: "ready", label: "Mark ready" },
  ready: { to: "completed", label: "Complete" },
  out_for_delivery: { to: "completed", label: "Complete" },
};

export function queueFulfilmentLabel(type: PosFulfillmentType): string {
  return FULFILMENT_LABEL[type] ?? type;
}

/**
 * A shipped order (S1) uses out_for_delivery for "handed to the courier" until
 * courier states arrive with S6, so the till says "Shipped", as the dashboard
 * and the shopper's order page do.
 */
export function queueStatusLabel(status: string, type: PosFulfillmentType): string {
  if (status === "out_for_delivery" && type === "shipping") return "Shipped";
  return STATUS_LABEL[status] ?? status;
}

/**
 * The one forward move the queue offers, or none. The server moves a ready
 * shipped order only to out_for_delivery, which the POS status endpoint does
 * not take, so a ready shipped order is shipped from the dashboard and the
 * till offers nothing rather than a "Complete" the server refuses.
 */
export function queueNextAction(status: string, type: PosFulfillmentType): QueueAction | undefined {
  if (status === "ready" && type === "shipping") return undefined;
  return NEXT[status];
}
