import { describe, it, expect } from "vitest";
import { vendorCalls } from "./dispatch";
import type { PublicTrackingConfig } from "./ids";

const ALL: PublicTrackingConfig = {
  metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890",
  snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234",
};
const NONE: PublicTrackingConfig = { metaPixelId: null, tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null };
const items = [{ id: "p1", name: "Pizza", price: 100, quantity: 2 }];

describe("vendorCalls", () => {
  it("sends a purchase to every configured vendor under ONE shared event id", () => {
    const calls = vendorCalls({ name: "purchase", items, value: 200, orderId: "o1", eventId: "purchase-o1" }, ALL, "EGP");
    expect(calls).toEqual([
      ["fbq", "track", "Purchase", { content_ids: ["p1"], contents: [{ id: "p1", quantity: 2 }], content_type: "product", num_items: 2, value: 200, currency: "EGP" }, { eventID: "purchase-o1" }],
      ["ttq.track", "CompletePayment", { contents: [{ content_id: "p1", content_name: "Pizza", price: 100, quantity: 2 }], content_type: "product", value: 200, currency: "EGP" }, { event_id: "purchase-o1" }],
      ["snaptr", "track", "PURCHASE", { item_ids: ["p1"], number_items: 2, price: 200, currency: "EGP", client_dedup_id: "purchase-o1", transaction_id: "o1" }],
      // GA4's documented purchase shape: transaction_id, value, currency, items.
      ["gtag", "event", "purchase", { transaction_id: "o1", value: 200, currency: "EGP", items: [{ item_id: "p1", item_name: "Pizza", price: 100, quantity: 2 }] }],
    ]);
  });

  it("sends variant ids as products, and a product with no variant chosen as a product group", () => {
    // Feeds list a variant under its own id with item_group_id = the product
    // id. Meta and TikTok match content_type "product" against item ids and
    // "product_group" against item_group_id.
    const variant = vendorCalls({ name: "add_to_cart", items: [{ id: "v1", name: "Shirt", price: 50, quantity: 1 }], value: 50, eventId: "e" }, ALL, "EGP");
    expect(variant[0][3]).toMatchObject({ content_ids: ["v1"], content_type: "product" });
    expect(variant[1][2]).toMatchObject({ contents: [expect.objectContaining({ content_id: "v1" })], content_type: "product" });
    const group = vendorCalls({ name: "view_content", items: [{ id: "shirt", name: "Shirt", price: 50, quantity: 1, group: true }], value: 50, eventId: "e" }, ALL, "EGP");
    expect(group[0][3]).toMatchObject({ content_ids: ["shirt"], content_type: "product_group" });
    expect(group[1][2]).toMatchObject({ content_type: "product_group" });
  });

  it("maps each shopping event to each vendor's standard name", () => {
    const names = (name: "view_content" | "add_to_cart" | "initiate_checkout") =>
      vendorCalls({ name, items, value: 200, eventId: "e" }, ALL, "EGP").map((c) => (c[0] === "ttq.track" ? c[1] : c[2]));
    expect(names("view_content")).toEqual(["ViewContent", "ViewContent", "VIEW_CONTENT", "view_item"]);
    expect(names("add_to_cart")).toEqual(["AddToCart", "AddToCart", "ADD_CART", "add_to_cart"]);
    expect(names("initiate_checkout")).toEqual(["InitiateCheckout", "InitiateCheckout", "START_CHECKOUT", "begin_checkout"]);
  });

  it("sends GA4 ecommerce events with currency, value and items and no transaction id before purchase", () => {
    const [ga] = vendorCalls({ name: "add_to_cart", items, value: 200, eventId: "e" }, { ...NONE, ga4MeasurementId: "G-ABCD1234" }, "EGP");
    expect(ga).toEqual(["gtag", "event", "add_to_cart", { currency: "EGP", value: 200, items: [{ item_id: "p1", item_name: "Pizza", price: 100, quantity: 2 }] }]);
  });

  it("sends a page view to every vendor, GA4's with the full page location and title", () => {
    expect(vendorCalls({ name: "page_view", eventId: "pv", url: "https://s.serveos.tech/p/pizza?lang=en", title: "Pizza · S" }, ALL, "EGP")).toEqual([
      ["fbq", "track", "PageView", {}, { eventID: "pv" }],
      ["ttq.page"],
      ["snaptr", "track", "PAGE_VIEW", { client_dedup_id: "pv" }],
      ["gtag", "event", "page_view", { page_location: "https://s.serveos.tech/p/pizza?lang=en", page_title: "Pizza · S" }],
    ]);
  });

  it("omits a GA4 page location that is not a full http(s) URL", () => {
    const [ga] = vendorCalls({ name: "page_view", eventId: "pv", url: "/relative" }, { ...NONE, ga4MeasurementId: "G-ABCD1234" }, "EGP");
    expect(ga).toEqual(["gtag", "event", "page_view", {}]);
  });

  it("calls only the vendors the store configured", () => {
    const calls = vendorCalls({ name: "add_to_cart", items, value: 200, eventId: "e" },
      { ...NONE, metaPixelId: "123456789012345" }, "EGP");
    expect(calls.map((c) => c[0])).toEqual(["fbq"]);
  });
});
