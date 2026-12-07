import type { I18n, MessageKey } from "@/lib/i18n";
import type { Order } from "@/server/ordering/schema";
import type { Shipment } from "@/server/shipping/couriers/schema";

const STEPS_COURIER = ["pending", "confirmed", "preparing", "ready", "awaiting_pickup", "in_delivery", "delivered"];
const STEPS_COURIER_RETURN = ["pending", "confirmed", "preparing", "ready", "awaiting_pickup", "in_delivery", "returning", "returned"];

/** Statuses after which the page stops listening. */
export const ORDER_PAGE_TERMINAL = ["completed", "rejected", "cancelled", "delivered", "returned"];

/**
 * The progress steps for an order that went to a courier (S6): the courier
 * states replace "out for delivery → completed". Null for every other order,
 * which keeps its existing steps.
 */
export function courierSteps(order: Pick<Order, "fulfillmentType" | "status">, shipment: Pick<Shipment, "state"> | null): string[] | null {
  if (order.fulfillmentType !== "shipping" || !shipment || shipment.state !== "active") return null;
  return order.status === "returning" || order.status === "returned" ? STEPS_COURIER_RETURN : STEPS_COURIER;
}

export type TrackingView = { courier: string; trackingNumber: string; trackingUrl: string | null };

/** Courier, tracking number and link for the shopper; null when the order has no active shipment. */
export function orderTrackingView(i18n: Pick<I18n, "t">, shipment: Pick<Shipment, "state" | "courier" | "trackingNumber" | "trackingUrl"> | null): TrackingView | null {
  // An active shipment always has its tracking number; a pending booking has none yet.
  if (!shipment || shipment.state !== "active" || !shipment.trackingNumber) return null;
  const url = shipment.trackingUrl && /^https:\/\//.test(shipment.trackingUrl) ? shipment.trackingUrl : null;
  return { courier: i18n.t(`courier.${shipment.courier}` as MessageKey), trackingNumber: shipment.trackingNumber, trackingUrl: url };
}
