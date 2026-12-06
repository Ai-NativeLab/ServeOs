import type { Metadata } from "next";
import { headers } from "next/headers";
import { getStorefrontMetadata } from "@/server/tenancy/storefront-metadata";
import { getTenantBySlug } from "@/server/tenancy";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { ServiceWorkerRegister } from "./sw-register";
import { bricolage, spaceGrotesk, jetbrainsMono, plexArabic } from "./fonts";
import "./globals.css";

const PLATFORM_METADATA: Metadata = {
  title: "ServeOS",
  description: "Restaurant ordering, reservations, and WhatsApp commerce.",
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
  // Marketing is Arabic-first and the proxy declares the locale, so the correct
  // dir/lang ship in the first byte — no client-side flip, no layout reflow.
  // Every other surface is unchanged: no x-locale, so en/ltr as before.
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";
  // A merchant colour is set on <body style={bodyStyle as React.CSSProperties | undefined}> so it also reaches the storefront pages
  // outside the template shell (checkout, order status, account). With no
  // merchant colour this is empty and those pages look exactly as before.
  const slug = h.get("x-tenant-slug");
  const tenant = isStorefront && slug ? await getTenantBySlug(slug) : null;
  const brand = tenant ? resolveStorefrontAccent(tenant.primaryColor, "") : null;
  const bodyStyle = brand?.source === "merchant" ? brandStyle(brand.accent, brand.foreground) : undefined;
  return (
    <html
      lang={locale}
      dir={locale === "ar" ? "rtl" : "ltr"}
      className={`${bricolage.variable} ${spaceGrotesk.variable} ${jetbrainsMono.variable} ${plexArabic.variable}`}
    >
      <head>{isStorefront && <link rel="manifest" href="/manifest.webmanifest" />}</head>
      <body style={bodyStyle as React.CSSProperties | undefined}>
        {isStorefront && <ServiceWorkerRegister />}
        {children}
      </body>
    </html>
  );
}
