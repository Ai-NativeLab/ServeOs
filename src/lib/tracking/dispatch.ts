import type { IdentifiedEvent, TrackedItem } from "./events";
import type { PublicTrackingConfig } from "./ids";

/**
 * Maps one storefront event to the vendor calls it produces (D6, D7). Pure, so
 * the mapping is tested without a browser; `runVendorCalls` executes it.
 *
 * Names: Meta standard events; TikTok's (purchase is `CompletePayment`, as
 * TikTok's own GTM templates map it — the server relay uses the same name);
 * Snap's upper-case events; GA4's recommended ecommerce events. Every call for
 * one event carries the same id: Meta `eventID`, TikTok `event_id`, Snap
 * `client_dedup_id`, Google `event_id`.
 */
export type VendorCall =
  | ["fbq", ...unknown[]]
  | ["ttq.track", ...unknown[]]
  | ["ttq.page"]
  | ["snaptr", ...unknown[]]
  | ["gtag", ...unknown[]]
  | ["dataLayer", Record<string, unknown>];

const NAMES = {
  view_content: { meta: "ViewContent", tiktok: "ViewContent", snap: "VIEW_CONTENT", google: "view_item" },
  add_to_cart: { meta: "AddToCart", tiktok: "AddToCart", snap: "ADD_CART", google: "add_to_cart" },
  initiate_checkout: { meta: "InitiateCheckout", tiktok: "InitiateCheckout", snap: "START_CHECKOUT", google: "begin_checkout" },
  purchase: { meta: "Purchase", tiktok: "CompletePayment", snap: "PURCHASE", google: "purchase" },
} as const;

const count = (items: TrackedItem[]) => items.reduce((s, i) => s + i.quantity, 0);

export function vendorCalls(event: IdentifiedEvent, config: PublicTrackingConfig, currency: string): VendorCall[] {
  const calls: VendorCall[] = [];
  const id = event.eventId;

  if (event.name === "page_view") {
    if (config.metaPixelId) calls.push(["fbq", "track", "PageView", {}, { eventID: id }]);
    if (config.tiktokPixelId) calls.push(["ttq.page"]);
    if (config.snapPixelId) calls.push(["snaptr", "track", "PAGE_VIEW", { client_dedup_id: id }]);
    return calls;
  }

  const names = NAMES[event.name];
  const { items, value } = event;
  const orderId = event.name === "purchase" ? event.orderId : undefined;

  if (config.metaPixelId) {
    calls.push(["fbq", "track", names.meta, {
      content_ids: items.map((i) => i.id),
      contents: items.map((i) => ({ id: i.id, quantity: i.quantity })),
      content_type: "product",
      num_items: count(items),
      value,
      currency,
    }, { eventID: id }]);
  }
  if (config.tiktokPixelId) {
    calls.push(["ttq.track", names.tiktok, {
      contents: items.map((i) => ({ content_id: i.id, content_name: i.name, price: i.price, quantity: i.quantity })),
      content_type: "product",
      value,
      currency,
    }, { event_id: id }]);
  }
  if (config.snapPixelId) {
    calls.push(["snaptr", "track", names.snap, {
      item_ids: items.map((i) => i.id),
      number_items: count(items),
      price: value,
      currency,
      client_dedup_id: id,
      ...(orderId ? { transaction_id: orderId } : {}),
    }]);
  }
  const googleItems = items.map((i) => ({ item_id: i.id, item_name: i.name, price: i.price, quantity: i.quantity }));
  if (config.ga4MeasurementId) {
    calls.push(["gtag", "event", names.google, {
      currency, value, items: googleItems, event_id: id, ...(orderId ? { transaction_id: orderId } : {}),
    }]);
  }
  if (config.gtmContainerId) {
    // Tag Manager's ecommerce convention: clear the previous ecommerce object first.
    calls.push(["dataLayer", { ecommerce: null }]);
    calls.push(["dataLayer", {
      event: names.google, event_id: id,
      ecommerce: { currency, value, items: googleItems, ...(orderId ? { transaction_id: orderId } : {}) },
    }]);
  }
  return calls;
}

type VendorWindow = Window & {
  fbq?: (...args: unknown[]) => void;
  ttq?: { track?: (...args: unknown[]) => void; page?: () => void };
  snaptr?: (...args: unknown[]) => void;
  gtag?: (...args: unknown[]) => void;
  dataLayer?: unknown[];
};

/** Executes the calls against the loaded (or still-queueing) vendor globals. */
export function runVendorCalls(calls: VendorCall[]): void {
  const w = window as VendorWindow;
  for (const call of calls) {
    try {
      const [target, ...args] = call;
      if (target === "fbq") w.fbq?.(...args);
      else if (target === "ttq.track") w.ttq?.track?.(...args);
      else if (target === "ttq.page") w.ttq?.page?.();
      else if (target === "snaptr") w.snaptr?.(...args);
      else if (target === "gtag") w.gtag?.(...args);
      else if (target === "dataLayer") (w.dataLayer ??= []).push(args[0]);
    } catch {
      // A vendor's runtime error must never break the storefront.
    }
  }
}
