import type { Metadata } from "next";
import { headers } from "next/headers";
import { getStorefrontMetadata, PLATFORM_ICONS } from "@/server/tenancy/storefront-metadata";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { LocaleProvider } from "@/lib/i18n/client";
import { ServiceWorkerRegister } from "./sw-register";
import { isTenantServable } from "@/server/tenancy";
import { getStorefrontTrackingConfig } from "@/server/tracking";
import { hasAnyTag } from "@/lib/tracking/ids";
import { TrackingRoot } from "./_components/storefront/TrackingRoot";
import { AttributionCapture } from "./_components/storefront/AttributionCapture";
import { storefrontFunnelToken } from "@/server/funnel/page-token";
import { bricolage, spaceGrotesk, jetbrainsMono, plexArabic } from "./fonts";
import "./globals.css";

const PLATFORM_METADATA: Metadata = {
  title: "ServeOS",
  description: "Restaurant ordering, reservations, and WhatsApp commerce.",
  icons: PLATFORM_ICONS,
};

/** A storefront is the merchant's site, so it carries the store's name,
 *  tagline and logo. Dashboard, admin and marketing keep the platform's. */
export async function generateMetadata(): Promise<Metadata> {
  const h = await headers();
  return (await getStorefrontMetadata(h.get("x-surface"), h.get("x-tenant-slug"))) ?? PLATFORM_METADATA;
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const h = await headers();
  const surface = h.get("x-surface");
  const isStorefront = surface === "storefront";
  // The proxy declares the locale — for marketing from the URL, for a
  // storefront from the shopper's cookie or the store's default — so the
  // correct dir/lang ship in the first byte: no client-side flip, no reflow.
  // Dashboard and admin get no x-locale, so en/ltr as before.
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";
  // A merchant colour is set on <body> so it also reaches the storefront pages
  // outside the template shell (checkout, order status, account). With no
  // merchant colour this is empty and those pages look exactly as before.
  const slug = h.get("x-tenant-slug");
  const tenant = isStorefront && slug ? await getRequestTenantBySlug(slug) : null;
  const brand = tenant ? resolveStorefrontAccent(tenant.primaryColor, "") : null;
  const bodyStyle = brand?.source === "merchant" ? brandStyle(brand) : undefined;
  // Advertising and analytics tags: storefront surface only, a live store only,
  // and only the vendors this store configured (G1). Consent is enforced
  // inside TrackingRoot; a store with no tags renders nothing at all.
  const tracking = tenant && isTenantServable(tenant) ? await getStorefrontTrackingConfig(tenant.id) : null;
  // G14: the short-lived token the funnel beacon must carry, bound to this
  // store and the visitor id the proxy issued with this page.
  const funnelToken = tenant ? await storefrontFunnelToken(h, tenant) : null;
  return (
    <html
      lang={locale}
      dir={locale === "ar" ? "rtl" : "ltr"}
      className={`${bricolage.variable} ${spaceGrotesk.variable} ${jetbrainsMono.variable} ${plexArabic.variable}`}
    >
      <head>{isStorefront && <link rel="manifest" href="/manifest.webmanifest" />}</head>
      <body data-surface={surface ?? undefined} data-funnel-token={funnelToken ?? undefined} style={bodyStyle as React.CSSProperties | undefined}>
        {isStorefront && <ServiceWorkerRegister />}
        {isStorefront && <AttributionCapture />}
        <LocaleProvider locale={locale}>
          {children}
          {tracking && hasAnyTag(tracking) && <TrackingRoot config={tracking} currency={tenant!.currency} />}
        </LocaleProvider>
      </body>
    </html>
  );
}
