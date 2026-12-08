/**
 * Storefront shopping events (G1). Storefront code EMITS; the tracking root
 * (mounted only when the store has tags) decides whether anything leaves the
 * browser — so a component never needs to know about consent or vendors.
 *
 * Emitted events wait in a small per-page-load queue on `window`, because the
 * component that emits (the order page, a product sheet) can mount before the
 * tracking root's effect has subscribed. The root drains the queue once the
 * shopper has accepted, and discards it on decline.
 */
import { beaconForEvent, sendFunnelBeacon } from "@/lib/funnel/beacon";

export type TrackedItem = {
  /** The catalog item id — the one the product feeds list (`catalogItemId`). */
  id: string;
  name: string;
  price: number;
  quantity: number;
  /** True when `id` is a product whose variant is not chosen yet: the feeds
   *  list it only as `item_group_id`, so it is sent as a product group. */
  group?: boolean;
  /** The product a variant id belongs to (first-party funnel steps are per
   *  product); absent when `id` is the product itself. */
  productId?: string;
};

/**
 * The id a pixel, the server relay and the catalog feeds all use for one
 * purchasable item (S8 F3): the variant id when a variant is chosen, the
 * product id otherwise. A variant's feed item carries the product id as
 * `item_group_id`.
 */
export function catalogItemId(line: { productId: string; variantId?: string | null }): string {
  return line.variantId || line.productId;
}

export type StorefrontEvent =
  | { name: "page_view"; url?: string; title?: string }
  | { name: "view_content"; items: TrackedItem[]; value: number }
  | { name: "add_to_cart"; items: TrackedItem[]; value: number }
  | { name: "initiate_checkout"; items: TrackedItem[]; value: number }
  | { name: "purchase"; items: TrackedItem[]; value: number; orderId: string };

/** An event as dispatched: one id shared by every vendor (D6). */
export type IdentifiedEvent = StorefrontEvent & { eventId: string };

export const TRACK_EVENT = "serveos-track";
const QUEUE_KEY = "__serveosTrackQueue";
const QUEUE_LIMIT = 50;

/** The purchase id the confirmation page AND the server relay both derive, so
 *  the two copies deduplicate without storing anything (D6). */
export function purchaseEventId(orderId: string): string {
  return `purchase-${orderId}`;
}

export function newEventId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

type TrackWindow = Window & { [QUEUE_KEY]?: IdentifiedEvent[] };

export function emitStorefrontEvent(event: StorefrontEvent, eventId?: string): IdentifiedEvent | null {
  if (typeof window === "undefined") return null;
  const identified = { ...event, eventId: eventId ?? (event.name === "purchase" ? purchaseEventId(event.orderId) : newEventId()) } as IdentifiedEvent;
  // G14: the first-party funnel beacon, independent of the vendor queue and
  // of advertising consent (funnel spec A3, A6).
  const beacon = beaconForEvent(event);
  if (beacon) sendFunnelBeacon(beacon);
  const w = window as TrackWindow;
  const queue = (w[QUEUE_KEY] ??= []);
  if (queue.length < QUEUE_LIMIT) queue.push(identified);
  window.dispatchEvent(new CustomEvent(TRACK_EVENT));
  return identified;
}

/** Takes every queued event (oldest first) and empties the queue. */
export function drainQueuedEvents(): IdentifiedEvent[] {
  if (typeof window === "undefined") return [];
  const w = window as TrackWindow;
  const queued = w[QUEUE_KEY] ?? [];
  w[QUEUE_KEY] = [];
  return queued;
}

export function itemsValue(items: TrackedItem[]): number {
  return Math.round(items.reduce((s, i) => s + i.price * i.quantity, 0) * 100) / 100;
}
