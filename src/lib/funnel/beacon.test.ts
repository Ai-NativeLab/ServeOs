import { describe, it, expect } from "vitest";
import { beaconForEvent, visitBeacon } from "./beacon";

const item = { id: "p-1", name: "Pizza", price: 100, quantity: 2 };

describe("funnel beacon payloads", () => {
  it("maps the storefront's shopping events to funnel steps, carrying only a product id", () => {
    expect(beaconForEvent({ name: "view_content", items: [item], value: 100 })).toEqual({ e: "product_view", p: "p-1" });
    expect(beaconForEvent({ name: "add_to_cart", items: [item], value: 200 })).toEqual({ e: "add_to_cart", p: "p-1" });
    expect(beaconForEvent({ name: "initiate_checkout", items: [item], value: 200 })).toEqual({ e: "checkout_start", p: "p-1" });
    // The order itself is recorded server-side, never by the browser.
    expect(beaconForEvent({ name: "purchase", items: [item], value: 200, orderId: "o-1" })).toBeNull();
    expect(beaconForEvent({ name: "page_view" })).toBeNull();
  });

  it("labels a visit with the session's source and campaign — nothing else from the attribution", () => {
    expect(visitBeacon(null)).toEqual({ e: "visit", s: "direct" });
    const a = {
      utmSource: "Facebook", utmMedium: "cpc", utmCampaign: "eid", utmTerm: null, utmContent: null,
      fbclid: "abc", ttclid: null, gclid: null, referrer: "https://m.facebook.com/", landingPath: "/p/pizza", firstSeenAt: 1,
    };
    expect(visitBeacon(a)).toEqual({ e: "visit", s: "facebook", c: "eid" });
  });
});
