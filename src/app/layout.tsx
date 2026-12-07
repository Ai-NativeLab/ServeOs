import type { Metadata } from "next";
import { headers } from "next/headers";
import { getStorefrontMetadata, PLATFORM_ICONS } from "@/server/tenancy/storefront-metadata";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getRequestPublishedTheme } from "@/server/themes/storefront";
import { storefrontBodyStyle } from "@/server/themes/render";
import { LocaleProvider } from "@/lib/i18n/client";
import { ServiceWorkerRegister } from "./sw-register";
import { bricolage, spaceGrotesk, jetbrainsMono, plexArabic, THEME_FONT_VARIABLES } from "./fonts";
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
  // shell (checkout, order status, account). With neither this is empty and
  // those pages look exactly as before.
  const slug = h.get("x-tenant-slug");
  const tenant = isStorefront && slug ? await getRequestTenantBySlug(slug) : null;
  const published = tenant ? await getRequestPublishedTheme(tenant.id) : null;
  const bodyStyle = tenant ? storefrontBodyStyle(tenant.primaryColor, published) : undefined;
  return (
    <html
      lang={locale}
      dir={locale === "ar" ? "rtl" : "ltr"}
      // Theme font variables only on the storefront: no other surface can
      // reference (and so download) a theme family.
      className={`${bricolage.variable} ${spaceGrotesk.variable} ${jetbrainsMono.variable} ${plexArabic.variable}${isStorefront ? ` ${THEME_FONT_VARIABLES}` : ""}`}
    >
      <head>{isStorefront && <link rel="manifest" href="/manifest.webmanifest" />}</head>
      <body data-surface={surface ?? undefined} style={bodyStyle as React.CSSProperties | undefined}>
        {isStorefront && <ServiceWorkerRegister />}
        <LocaleProvider locale={locale}>{children}</LocaleProvider>
      </body>
    </html>
  );
}
