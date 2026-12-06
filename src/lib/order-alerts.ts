/**
 * New-order alert logic shared by the dashboard's alert listener — pure, so
 * the rules are testable without a browser. The network and the DOM live in
 * src/components/dashboard/OrderAlerts.tsx.
 */

export type AlertOrder = {
  id: string;
  orderNumber: number;
  total: string;
  fulfillmentType: "pickup" | "delivery";
};

/** What GET /api/dashboard/order-alerts answers. `cursor` is the server's own
 *  clock — the browser's is never trusted to decide what counts as new. */
export type AlertFeed = { orders: AlertOrder[]; cursor: string };

export type AlertState = { cursor: string | null; seen: string[] };

export const initialAlertState: AlertState = { cursor: null, seen: [] };

/** Enough to cover the feed's overlap window many times over. */
const MAX_SEEN = 200;

/**
 * Folds one feed response into the listener's memory and says which orders
 * are news. The feed deliberately re-sends recent orders (see
 * listNewOnlineOrders), so "new" is decided here, by id — an order alerts
 * exactly once however many polls it appears in. The first response is the
 * baseline: whatever already existed when the page opened is remembered, not
 * announced.
 */
export function nextAlertState(state: AlertState, feed: AlertFeed): { state: AlertState; fresh: AlertOrder[] } {
  const known = new Set(state.seen);
  const unseen = feed.orders.filter((o) => !known.has(o.id));
  const seen = [...state.seen, ...unseen.map((o) => o.id)].slice(-MAX_SEEN);
  return {
    state: { cursor: feed.cursor, seen },
    fresh: state.cursor === null ? [] : unseen,
  };
}

export type AlertNotification = { title: string; body: string; url: string; tag: string };

/** Same words and the same tag as the web push for this order
 *  (orderPlacedMessage, server side), so when both reach one device the
 *  second replaces the first instead of stacking beside it. Like the push it
 *  names no customer: an OS notification outlives the tab and shows on a
 *  locked screen. */
export function alertNotification(order: AlertOrder): AlertNotification {
  const type = order.fulfillmentType === "delivery" ? "Delivery" : "Pickup";
  return {
    title: `New order #${order.orderNumber}`,
    body: `${type} · ${order.total}`,
    url: `/dashboard/orders/${order.id}`,
    tag: `order-${order.id}`,
  };
}

const POLL_MS = 8_000;
const RELAXED_POLL_MS = 60_000;

/** The fallback cadence. Eight seconds on its own keeps the worst case inside
 *  the ten-second target; relaxed only while realtime is actually carrying
 *  the news. */
export function alertPollMs(live: boolean): number {
  return live ? RELAXED_POLL_MS : POLL_MS;
}

/** A VAPID public key arrives URL-safe base64; `pushManager.subscribe` wants
 *  the raw bytes. */
export function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
