import { describe, it, expect } from "vitest";
import { vendorScripts, installVendorStubs } from "./loaders";
import type { PublicTrackingConfig } from "./ids";

const NONE: PublicTrackingConfig = { metaPixelId: null, tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null };
const ALL: PublicTrackingConfig = {
  metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890",
  snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234",
};

describe("vendorScripts", () => {
  it("lists one script per configured vendor and nothing for an empty store", () => {
    expect(vendorScripts(NONE)).toEqual([]);
    expect(vendorScripts(ALL)).toEqual([
      { id: "tracking-meta", src: "https://connect.facebook.net/en_US/fbevents.js" },
      { id: "tracking-tiktok", src: "https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=CABCDEFGHIJ1234567890&lib=ttq" },
      { id: "tracking-snap", src: "https://sc-static.net/scevent.min.js" },
      // The Google tag's gtag.js loader, as Google's platform-integration guide documents it.
      { id: "tracking-ga4", src: "https://www.googletagmanager.com/gtag/js?id=G-ABCD1234" },
    ]);
  });

  it("re-validates ids, so a bad value never reaches a script URL", () => {
    expect(vendorScripts({ ...NONE, tiktokPixelId: "X&lib=evil<script>", ga4MeasurementId: "G-1\"" })).toEqual([]);
  });

  it("never loads a Tag Manager container, whatever the config carries", () => {
    const smuggled = { ...ALL, gtmContainerId: "GTM-AB12CD3" } as unknown as PublicTrackingConfig;
    expect(vendorScripts(smuggled).some((s) => s.src.includes("gtm.js"))).toBe(false);
  });
});

describe("installVendorStubs", () => {
  it("installs queueing globals that hold calls until the vendor file arrives", () => {
    const w = {} as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, ALL);
    const fbq = w.fbq as ((...a: unknown[]) => void) & { queue: unknown[][] };
    expect(fbq.queue[0]).toEqual(["init", "123456789012345"]);
    fbq("track", "PageView");
    expect(fbq.queue[1]).toEqual(["track", "PageView"]);

    const ttq = w.ttq as unknown[] & { track: (...a: unknown[]) => void; _i: Record<string, unknown> };
    expect(Object.keys(ttq._i)).toEqual(["CABCDEFGHIJ1234567890"]);
    ttq.track("ViewContent", {}, { event_id: "e" });
    expect(ttq.at(-1)).toEqual(["track", "ViewContent", {}, { event_id: "e" }]);

    const snaptr = w.snaptr as { queue: unknown[][] };
    expect(snaptr.queue[0]).toEqual(["init", "6abc82ca-4a3a-4391-98ba-0317a8471234", {}]);
  });

  it("configures the GA4 measurement id with gtag('config') and leaves page views to the dispatcher", () => {
    const w = {} as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, { ...NONE, ga4MeasurementId: "G-ABCD1234" });
    expect(typeof w.gtag).toBe("function");
    // gtag pushes its `arguments` object; compare as plain arrays.
    const pushed = (w.dataLayer as ArrayLike<unknown>[]).map((a) => Array.from(a));
    expect(pushed[0][0]).toBe("js");
    expect(pushed[0][1]).toBeInstanceOf(Date);
    expect(pushed[1]).toEqual(["config", "G-ABCD1234", { send_page_view: false }]);
    // No Tag Manager bootstrap event.
    expect(pushed.some((e) => JSON.stringify(e).includes("gtm.js"))).toBe(false);
  });

  it("gives the TikTok stub the consent methods TikTok's base code lists", () => {
    const w = {} as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, { ...NONE, tiktokPixelId: "CABCDEFGHIJ1234567890" });
    const ttq = w.ttq as unknown[] & { methods: string[]; revokeConsent: () => void };
    expect(ttq.methods).toEqual(expect.arrayContaining(["holdConsent", "revokeConsent", "grantConsent"]));
    ttq.revokeConsent();
    expect(ttq.at(-1)).toEqual(["revokeConsent"]);
  });

  it("does not reinstall over an existing global", () => {
    const existing = () => {};
    const w = { fbq: existing } as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, { ...NONE, metaPixelId: "123456789012345" });
    expect(w.fbq).toBe(existing);
  });
});
