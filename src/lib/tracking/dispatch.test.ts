import { describe, it, expect } from "vitest";
import { vendorCalls } from "./dispatch";
import type { PublicTrackingConfig } from "./ids";

const ALL: PublicTrackingConfig = {
  metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890",
  snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234", gtmContainerId: "GTM-AB12CD3",
};
const items = [{ id: "p1", name: "Pizza", price: 100, quantity: 2 }];

describe("vendorCalls", () => {
  it("sends a purchase to every configured vendor under ONE shared event id", () => {
    const calls = vendorCalls({ name: "purchase", items, value: 200, orderId: "o1", eventId: "purchase-o1" }, ALL, "EGP");
    expect(calls).toEqual([
      ["fbq", "track", "Purchase", { content_ids: ["p1"], contents: [{ id: "p1", quantity: 2 }], content_type: "product", num_items: 2, value: 200, currency: "EGP" }, { eventID: "purchase-o1" }],
      ["ttq.track", "CompletePayment", { contents: [{ content_id: "p1", content_name: "Pizza", price: 100, quantity: 2 }], content_type: "product", value: 200, currency: "EGP" }, { event_id: "purchase-o1" }],
      ["snaptr", "track", "PURCHASE", { item_ids: ["p1"], number_items: 2, price: 200, currency: "EGP", client_dedup_id: "purchase-o1", transaction_id: "o1" }],
      ["gtag", "event", "purchase", { currency: "EGP", value: 200, items: [{ item_id: "p1", item_name: "Pizza", price: 100, quantity: 2 }], event_id: "purchase-o1", transaction_id: "o1" }],
      ["dataLayer", { ecommerce: null }],
      ["dataLayer", { event: "purchase", event_id: "purchase-o1", ecommerce: { currency: "EGP", value: 200, items: [{ item_id: "p1", item_name: "Pizza", price: 100, quantity: 2 }], transaction_id: "o1" } }],
    ]);
  });

  it("maps each shopping event to each vendor's standard name", () => {
    const names = (name: "view_content" | "add_to_cart" | "initiate_checkout") =>
      vendorCalls({ name, items, value: 200, eventId: "e" }, ALL, "EGP").map((c) => (c[0] === "dataLayer" ? (c[1] as { event?: string }).event : c[0] === "ttq.track" ? c[1] : c[2]));
    expect(names("view_content")).toEqual(["ViewContent", "ViewContent", "VIEW_CONTENT", "view_item", undefined, "view_item"]);
    expect(names("add_to_cart")).toEqual(["AddToCart", "AddToCart", "ADD_CART", "add_to_cart", undefined, "add_to_cart"]);
    expect(names("initiate_checkout")).toEqual(["InitiateCheckout", "InitiateCheckout", "START_CHECKOUT", "begin_checkout", undefined, "begin_checkout"]);
  });

  it("sends a page view with the shared id; Google's tags count their own page views", () => {
    expect(vendorCalls({ name: "page_view", eventId: "pv" }, ALL, "EGP")).toEqual([
      ["fbq", "track", "PageView", {}, { eventID: "pv" }],
      ["ttq.page"],
      ["snaptr", "track", "PAGE_VIEW", { client_dedup_id: "pv" }],
    ]);
  });

  it("calls only the vendors the store configured", () => {
    const calls = vendorCalls({ name: "add_to_cart", items, value: 200, eventId: "e" },
      { metaPixelId: "123456789012345", tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null, gtmContainerId: null }, "EGP");
    expect(calls.map((c) => c[0])).toEqual(["fbq"]);
  });
});
