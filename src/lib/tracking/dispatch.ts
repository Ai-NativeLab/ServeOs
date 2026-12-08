import type { IdentifiedEvent, TrackedItem } from "./events";
import type { PublicTrackingConfig } from "./ids";

/**
 * Maps one storefront event to the vendor calls it produces (D6, D7). Pure, so
 * the mapping is tested without a browser; `runVendorCalls` executes it.
 *
 * Names: Meta standard events; TikTok's (purchase is `CompletePayment`, as
 * TikTok's own GTM templates map it — the server relay uses the same name);
 * Snap's upper-case events; GA4's recommended ecommerce events. Every vendor
 * that deduplicates gets the same id: Meta `eventID`, TikTok `event_id`, Snap
 * `client_dedup_id`. GA4 has no event-id deduplication, so its calls carry
 * exactly the documented parameters: `page_view` with `page_location` (a full
 * URL) and `page_title` (developers.google.com/analytics/devguides/collection/ga4/views),
 * and the ecommerce events with `currency`, `value`, `items` (`item_id`,
 * `item_name`, `price`, `quantity`) plus `transaction_id` on `purchase`
 * (developers.google.com/analytics/devguides/collection/ga4/ecommerce?client_type=gtag).
 */
export type VendorCall =
  | ["fbq", ...unknown[]]
  | ["ttq.track", ...unknown[]]
  | ["ttq.page"]
  | ["snaptr", ...unknown[]]
  | ["gtag", ...unknown[]];

const NAMES = {
  view_content: { meta: "ViewContent", tiktok: "ViewContent", snap: "VIEW_CONTENT", google: "view_item" },
  add_to_cart: { meta: "AddToCart", tiktok: "AddToCart", snap: "ADD_CART", google: "add_to_cart" },
  initiate_checkout: { meta: "InitiateCheckout", tiktok: "InitiateCheckout", snap: "START_CHECKOUT", google: "begin_checkout" },
  purchase: { meta: "Purchase", tiktok: "CompletePayment", snap: "PURCHASE", google: "purchase" },
} as const;

const count = (items: TrackedItem[]) => items.reduce((s, i) => s + i.quantity, 0);

/**
 * Meta: "If the IDs being passed in content_ids or contents are IDs of
 * products, then the value should be product" — `product_group` for product
 * group ids (developers.facebook.com/docs/meta-pixel/reference). TikTok reads
 * the same two values the same way (sku_id → product, item_group_id →
 * product_group). Feeds list variant ids as items and the product id as
 * item_group_id, so only a product with no variant chosen is a group.
 */
const contentType = (items: TrackedItem[]) => (items.length > 0 && items.every((i) => i.group) ? "product_group" : "product");

export function vendorCalls(event: IdentifiedEvent, config: PublicTrackingConfig, currency: string): VendorCall[] {
  const calls: VendorCall[] = [];
  const id = event.eventId;

  if (event.name === "page_view") {
    if (config.metaPixelId) calls.push(["fbq", "track", "PageView", {}, { eventID: id }]);
    if (config.tiktokPixelId) calls.push(["ttq.page"]);
    if (config.snapPixelId) calls.push(["snaptr", "track", "PAGE_VIEW", { client_dedup_id: id }]);
    if (config.ga4MeasurementId) {
      calls.push(["gtag", "event", "page_view", {
        ...(isFullUrl(event.url) ? { page_location: event.url } : {}),
        ...(event.title ? { page_title: event.title } : {}),
      }]);
    }
    return calls;
  }

  const names = NAMES[event.name];
  const { items, value } = event;
  const orderId = event.name === "purchase" ? event.orderId : undefined;

  if (config.metaPixelId) {
    calls.push(["fbq", "track", names.meta, {
      content_ids: items.map((i) => i.id),
      contents: items.map((i) => ({ id: i.id, quantity: i.quantity })),
      content_type: contentType(items),
      num_items: count(items),
      value,
      currency,
    }, { eventID: id }]);
  }
  if (config.tiktokPixelId) {
    calls.push(["ttq.track", names.tiktok, {
      contents: items.map((i) => ({ content_id: i.id, content_name: i.name, price: i.price, quantity: i.quantity })),
      content_type: contentType(items),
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
    calls.push(["gtag", "event", names.google, orderId
      ? { transaction_id: orderId, value, currency, items: googleItems }
      : { currency, value, items: googleItems }]);
  }
  return calls;
}

function isFullUrl(url: string | undefined): url is string {
  return typeof url === "string" && /^https?:\/\//.test(url);
}

type VendorWindow = Window & {
  fbq?: (...args: unknown[]) => void;
  ttq?: { track?: (...args: unknown[]) => void; page?: () => void };
  snaptr?: (...args: unknown[]) => void;
  gtag?: (...args: unknown[]) => void;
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
    } catch {
      // A vendor's runtime error must never break the storefront.
    }
  }
}
