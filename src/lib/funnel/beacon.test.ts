import { describe, it, expect, vi, afterEach } from "vitest";
import { beaconForEvent, sendFunnelBeacon, visitBeacon } from "./beacon";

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

describe("funnel beacon: per product, token-bound, and silent after a decline", () => {
  it("reports a variant line under its PRODUCT, since funnel steps are per product", () => {
    const variantLine = { id: "v-1", productId: "p-1", name: "Shirt", price: 50, quantity: 1 };
    expect(beaconForEvent({ name: "add_to_cart", items: [variantLine], value: 50 })).toEqual({ e: "add_to_cart", p: "p-1" });
  });

  function browser(opts: { token?: string; cookie?: string }) {
    const sent: string[] = [];
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", { cookie: opts.cookie ?? "", body: { dataset: opts.token ? { funnelToken: opts.token } : {} } });
    vi.stubGlobal("navigator", { sendBeacon: (_: string, blob: Blob) => { void blob.text().then((t) => sent.push(t)); return true; } });
    return sent;
  }
  afterEach(() => vi.unstubAllGlobals());

  it("carries the page's token, and sends nothing without one", async () => {
    let sent = browser({ token: "abc.def" });
    sendFunnelBeacon({ e: "visit", s: "direct" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.map((b) => JSON.parse(b))).toEqual([{ e: "visit", s: "direct", k: "abc.def" }]);
    vi.unstubAllGlobals();
    sent = browser({});
    sendFunnelBeacon({ e: "visit", s: "direct" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
  });

  it("sends nothing once the shopper has declined", async () => {
    const sent = browser({ token: "abc.def", cookie: "serveos_consent=denied" });
    sendFunnelBeacon({ e: "visit", s: "direct" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
  });
});
