import { describe, it, expect } from "vitest";
import { vendorScripts, installVendorStubs } from "./loaders";
import type { PublicTrackingConfig } from "./ids";

const NONE: PublicTrackingConfig = { metaPixelId: null, tiktokPixelId: null, snapPixelId: null, ga4MeasurementId: null, gtmContainerId: null };

describe("vendorScripts", () => {
  it("lists one script per configured vendor and nothing for an empty store", () => {
    expect(vendorScripts(NONE)).toEqual([]);
    expect(vendorScripts({ ...NONE, metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890", snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234", gtmContainerId: "GTM-AB12CD3" })).toEqual([
      { id: "tracking-meta", src: "https://connect.facebook.net/en_US/fbevents.js" },
      { id: "tracking-tiktok", src: "https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=CABCDEFGHIJ1234567890&lib=ttq" },
      { id: "tracking-snap", src: "https://sc-static.net/scevent.min.js" },
      { id: "tracking-ga4", src: "https://www.googletagmanager.com/gtm.js?id=G-ABCD1234" },
      { id: "tracking-gtm", src: "https://www.googletagmanager.com/gtm.js?id=GTM-AB12CD3" },
    ]);
  });

  it("re-validates ids, so a bad value never reaches a script URL", () => {
    expect(vendorScripts({ ...NONE, tiktokPixelId: "X&lib=evil<script>", gtmContainerId: "GTM-1\"" })).toEqual([]);
  });
});

describe("installVendorStubs", () => {
  it("installs queueing globals that hold calls until the vendor file arrives", () => {
    const w = {} as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, { metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890", snapPixelId: "6abc82ca-4a3a-4391-98ba-0317a8471234", ga4MeasurementId: "G-ABCD1234", gtmContainerId: "GTM-AB12CD3" });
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

    const dataLayer = w.dataLayer as unknown[];
    expect(dataLayer.some((e) => (e as { event?: string }).event === "gtm.js")).toBe(true);
    expect(typeof w.gtag).toBe("function");
  });

  it("does not reinstall over an existing global", () => {
    const existing = () => {};
    const w = { fbq: existing } as Record<string, unknown>;
    installVendorStubs(w as unknown as Window, { ...NONE, metaPixelId: "123456789012345" });
    expect(w.fbq).toBe(existing);
  });
});
