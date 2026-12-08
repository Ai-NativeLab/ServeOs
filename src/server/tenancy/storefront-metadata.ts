import type { Metadata } from "next";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { isOwnStorageUrl } from "@/lib/storage-url";
import { storePrimaryUrl, type PrimaryUrlTenant } from "@/server/domains/primary-url";
import { getRequestTenantBySlug } from "./request-tenant";
import type { Tenant } from "./schema";

/**
 * The platform's own icons, named explicitly.
 *
 * They used to be file-based metadata (app/favicon.ico, app/icon.svg,
 * app/apple-icon.tsx), and Next ALWAYS prepends a file-based favicon.ico to
 * the icon list — ahead of anything `generateMetadata` returns — so a store's
 * logo could never be the first icon in its own tab. favicon.ico now lives in
 * public/, and every surface that wants the platform icons says so with this
 * list (the other two files are only auto-added when no icons are declared,
 * so declaring them keeps the same three tags as before).
 */
export const PLATFORM_ICONS: NonNullable<Metadata["icons"]> = {
  icon: [
    { url: "/favicon.ico", sizes: "256x256", type: "image/x-icon" },
    { url: "/icon.svg", sizes: "any", type: "image/svg+xml" },
  ],
  apple: [{ url: "/apple-icon", sizes: "180x180", type: "image/png" }],
};

/**
 * What a storefront tells browsers and link unfurlers about itself: the
 * store's own name, tagline and logo instead of the platform's.
 *
 * ICONS: with a logo, the logo is the ONLY icon declared (icon, shortcut and
 * apple-touch), so nothing of the platform's can outrank it. Without one, the
 * platform icons.
 *
 * SOCIAL IMAGE: only a logo on our own storage. `logoUrl` is a free-text field,
 * and a link preview is fetched by every unfurler that sees the store's URL.
 */
export function buildStorefrontMetadata(
  tenant: Pick<Tenant, "name" | "tagline" | "logoUrl"> & Partial<PrimaryUrlTenant>,
  storageUrl: string | undefined = process.env.SUPABASE_URL,
): Metadata {
  const description = tenant.tagline?.trim() || undefined;
  // CANONICAL ADDRESS (#234): the store's primary URL — its custom domain when
  // live, else the slug address — anchors og:url and every relative metadata
  // URL, whichever host the page was served on.
  const primary = tenant.slug
    ? storePrimaryUrl({ slug: tenant.slug, customDomain: tenant.customDomain ?? null, customDomainLive: tenant.customDomainLive ?? false })
    : null;
  const logo = sanitizeHttpUrl(tenant.logoUrl);
  const socialImage = logo && isOwnStorageUrl(logo, storageUrl) ? logo : null;
  return {
    ...(primary && { metadataBase: new URL(primary) }),
    title: tenant.name,
    description,
    openGraph: {
      type: "website",
      ...(primary && { url: primary }),
      title: tenant.name,
      siteName: tenant.name,
      description,
      ...(socialImage && { images: [{ url: socialImage }] }),
    },
    twitter: {
      card: "summary",
      title: tenant.name,
      description,
      ...(socialImage && { images: [socialImage] }),
    },
    icons: logo ? { icon: [{ url: logo }], shortcut: [{ url: logo }], apple: [{ url: logo }] } : PLATFORM_ICONS,
  };
}

/** Storefront metadata for a request, or null when the request is not a known
 *  store's storefront — the caller then keeps the platform's own metadata. */
export async function getStorefrontMetadata(surface: string | null, slug: string | null): Promise<Metadata | null> {
  if (surface !== "storefront" || !slug) return null;
  const tenant = await getRequestTenantBySlug(slug);
  return tenant ? buildStorefrontMetadata(tenant) : null;
}

/**
 * The storefront home's canonical link (#234): the store's primary address, so
 * the `{slug}.<root>` copy and the custom-domain copy consolidate on one URL.
 * Only the home page declares it — the root layout cannot know the path, and a
 * layout-level canonical would point every page at the home page.
 */
export async function getStorefrontHomeMetadata(surface: string | null, slug: string | null): Promise<Metadata> {
  if (surface !== "storefront" || !slug) return {};
  const tenant = await getRequestTenantBySlug(slug);
  return tenant ? { alternates: { canonical: storePrimaryUrl(tenant, "/") } } : {};
}
