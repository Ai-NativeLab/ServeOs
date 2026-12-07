import type { OrderStatus, FulfillmentType } from "./schema";

/** The courier states (S6). Only courier updates move an order into or between them. */
export const COURIER_STATES: readonly OrderStatus[] = ["awaiting_pickup", "in_delivery", "delivered", "returning", "returned"];

export type TransitionContext = {
  /** The order has an active courier shipment. Meaningful only for `shipping`. */
  hasShipment?: boolean;
};

/**
 * Allowed next statuses from a given status, given the fulfillment type.
 *
 * Without a shipment every path is exactly the pre-S6 one, including a shipped
 * order's manual `ready → out_for_delivery ("Mark shipped") → completed` for a
 * merchant who ships without an integrated courier. With a shipment (S6) a
 * shipped order follows the courier: sent from confirmed/preparing/ready to
 * `awaiting_pickup`, then `in_delivery`, and ends `delivered` or, through
 * `returning`, `returned`. Pickup and delivery ignore `hasShipment` entirely.
 */
export function nextStatuses(from: OrderStatus, fulfillment: FulfillmentType, ctx: TransitionContext = {}): OrderStatus[] {
  if (fulfillment === "shipping" && ctx.hasShipment) return courierNext(from);
  switch (from) {
    case "pending": return ["confirmed", "rejected", "cancelled"];
    case "confirmed": return ["preparing", "cancelled"];
    case "preparing": return ["ready", "cancelled"];
    // A shipped order (S1) without a courier shipment follows delivery:
    // out_for_delivery reads as "shipped". Pickup alone completes from ready.
    case "ready": return fulfillment === "pickup" ? ["completed", "cancelled"] : ["out_for_delivery", "cancelled"];
    case "out_for_delivery": return ["completed", "cancelled"];
    default: return []; // completed, rejected, cancelled are terminal; courier states need a shipment
  }
}

function courierNext(from: OrderStatus): OrderStatus[] {
  switch (from) {
    case "confirmed":
    case "preparing":
    case "ready": return ["awaiting_pickup"];
    case "awaiting_pickup": return ["in_delivery", "delivered", "returning", "cancelled"];
    case "in_delivery": return ["delivered", "returning"];
    case "returning": return ["returned"];
    default: return []; // delivered, returned and every terminal state
  }
}

export function canTransition(from: OrderStatus, to: OrderStatus, fulfillment: FulfillmentType, ctx: TransitionContext = {}): boolean {
  return nextStatuses(from, fulfillment, ctx).includes(to);
}
