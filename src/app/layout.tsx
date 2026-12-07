import type { Metadata } from "next";
import { headers } from "next/headers";
import { getStorefrontMetadata, PLATFORM_ICONS } from "@/server/tenancy/storefront-metadata";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { resolveStorefrontTheme } from "@/server/themes/storefront";
import { storefrontBodyStyle } from "@/server/themes/render";
import { LocaleProvider } from "@/lib/i18n/client";
import { ServiceWorkerRegister } from "./sw-register";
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
  // The store's published theme — or, without one, its merchant colour — is
  // set on <body> so it also reaches the storefront pages outside the template
  // shell (checkout, order status, account) and the pop-ups rendered into
  // <body>. With neither this is empty and those pages look exactly as before.
  // On the customizer's preview link (the proxy's x-theme-preview, verified
  // here) it is the DRAFT from the first byte — the same cached read the page
  // makes, so the page's shell and <body> always agree.
  const slug = h.get("x-tenant-slug");
  const tenant = isStorefront && slug ? await getRequestTenantBySlug(slug) : null;
  const theme = tenant ? (await resolveStorefrontTheme(tenant.id, h.get("x-theme-preview"))).theme : null;
  const bodyStyle = tenant ? storefrontBodyStyle(tenant.primaryColor, theme) : undefined;
  return (
    <html
      lang={locale}
      dir={locale === "ar" ? "rtl" : "ltr"}
      // The storefront theme families are not loaded here: their CSS ships
      // only with the storefront's own routes (<StorefrontThemeFonts>).
      className={`${bricolage.variable} ${spaceGrotesk.variable} ${jetbrainsMono.variable} ${plexArabic.variable}`}
    >
      <head>{isStorefront && <link rel="manifest" href="/manifest.webmanifest" />}</head>
      <body data-surface={surface ?? undefined} style={bodyStyle as React.CSSProperties | undefined}>
        {isStorefront && <ServiceWorkerRegister />}
        <LocaleProvider locale={locale}>{children}</LocaleProvider>
      </body>
    </html>
  );
}
