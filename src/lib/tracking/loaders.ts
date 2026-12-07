/* eslint-disable @typescript-eslint/no-explicit-any -- vendor globals are untyped queue functions */
import { sanitizePublicTrackingConfig, type PublicTrackingConfig } from "./ids";

/**
 * Vendor loaders without inline script (D4).
 *
 * Each vendor's published base code does two things: define a global that
 * queues calls, and insert the vendor's script. The first half is ported here
 * as TypeScript (`installVendorStubs`), the second is a `next/script` tag
 * (`vendorScripts`) — so no tenant text is ever interpolated into script
 * source, and the only place an id appears is a re-validated URL query.
 *
 * Sources (read 2026-12-07): Meta Pixel base code
 * (developers.facebook.com/docs/meta-pixel/get-started), TikTok pixel base code
 * (`ttq.load`, `events.js?sdkid=…&lib=ttq`), Snap Pixel `pixel_javascript`
 * (developers.snap.com/api/marketing-api/Ads-API/snap-pixel) and the Google tag
 * snippet for platforms that install a customer's tag
 * (developers.google.com/tag-platform/devguides/gtag-integration):
 * `gtag/js?id=<tag id>`, `gtag('js', new Date())`, `gtag('config', <tag id>)`.
 * TikTok's consent methods (holdConsent / revokeConsent / grantConsent) are in
 * the method list per business-api.tiktok.com/portal/docs/pixel-cookie-consent-mode/v1.3.
 *
 * No Google Tag Manager container: see `./ids` and the G1 spec, D15.
 */

export const VENDOR_ORIGINS = {
  meta: ["https://connect.facebook.net", "https://www.facebook.com"],
  tiktok: ["https://analytics.tiktok.com"],
  snap: ["https://sc-static.net", "https://tr.snapchat.com"],
  google: ["https://www.googletagmanager.com", "https://www.google-analytics.com"],
} as const;

export function vendorScripts(raw: PublicTrackingConfig): { id: string; src: string }[] {
  const c = sanitizePublicTrackingConfig(raw);
  const out: { id: string; src: string }[] = [];
  if (c.metaPixelId) out.push({ id: "tracking-meta", src: "https://connect.facebook.net/en_US/fbevents.js" });
  if (c.tiktokPixelId) out.push({ id: "tracking-tiktok", src: `https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${c.tiktokPixelId}&lib=ttq` });
  if (c.snapPixelId) out.push({ id: "tracking-snap", src: "https://sc-static.net/scevent.min.js" });
  if (c.ga4MeasurementId) out.push({ id: "tracking-ga4", src: `https://www.googletagmanager.com/gtag/js?id=${c.ga4MeasurementId}` });
  return out;
}

const TIKTOK_METHODS = [
  "page", "track", "identify", "instances", "debug", "on", "off", "once", "ready", "alias", "group",
  "enableCookie", "disableCookie", "holdConsent", "revokeConsent", "grantConsent",
];

export function installVendorStubs(win: Window, raw: PublicTrackingConfig): void {
  const w = win as any;
  const c = sanitizePublicTrackingConfig(raw);

  if (c.metaPixelId && !w.fbq) {
    const n: any = function (...args: unknown[]) {
      if (n.callMethod) n.callMethod(...args);
      else n.queue.push(args);
    };
    w.fbq = n;
    if (!w._fbq) w._fbq = n;
    n.push = n;
    n.loaded = true;
    n.version = "2.0";
    n.queue = [];
    n("init", c.metaPixelId);
  }

  if (c.tiktokPixelId && !w.ttq) {
    w.TiktokAnalyticsObject = "ttq";
    const ttq: any = (w.ttq = []);
    ttq.methods = TIKTOK_METHODS;
    ttq.setAndDefer = (target: any, method: string) => {
      target[method] = (...args: unknown[]) => target.push([method, ...args]);
    };
    for (const m of TIKTOK_METHODS) ttq.setAndDefer(ttq, m);
    ttq.instance = (id: string) => {
      const inst = ttq._i[id] || [];
      for (const m of TIKTOK_METHODS) ttq.setAndDefer(inst, m);
      return inst;
    };
    // `ttq.load` minus the script insertion, which `vendorScripts` does.
    const src = "https://analytics.tiktok.com/i18n/pixel/events.js";
    ttq._i = { [c.tiktokPixelId]: Object.assign([], { _u: src }) };
    ttq._t = { [c.tiktokPixelId]: Date.now() };
    ttq._o = { [c.tiktokPixelId]: {} };
  }

  if (c.snapPixelId && !w.snaptr) {
    const a: any = function (...args: unknown[]) {
      if (a.handleRequest) a.handleRequest(...args);
      else a.queue.push(args);
    };
    a.queue = [];
    w.snaptr = a;
    a("init", c.snapPixelId, {});
  }

  if (c.ga4MeasurementId && !w.gtag) {
    w.dataLayer = w.dataLayer || [];
    // gtag must push the `arguments` object itself, not an array copy.
    w.gtag = function () {
      // eslint-disable-next-line prefer-rest-params
      w.dataLayer.push(arguments);
    };
    w.gtag("js", new Date());
    // The storefront is a single-page app: the dispatcher sends one `page_view`
    // per navigation (with page_location), so the config's automatic one is off
    // (developers.google.com/analytics/devguides/collection/ga4/views).
    w.gtag("config", c.ga4MeasurementId, { send_page_view: false });
  }
}
