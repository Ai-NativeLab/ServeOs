import type { Metadata } from "next";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { getTenantBySlug } from "./service";
import type { Tenant } from "./schema";

/**
 * What a storefront tells browsers and link unfurlers about itself: the
 * store's own name, tagline and logo instead of the platform's.
 *
 * With no logo, `icons` and the preview images are omitted entirely rather
 * than set to a placeholder — Next then keeps the app's file-based icons.
 */
export function buildStorefrontMetadata(tenant: Pick<Tenant, "name" | "tagline" | "logoUrl">): Metadata {
  const description = tenant.tagline?.trim() || undefined;
  const logo = sanitizeHttpUrl(tenant.logoUrl);
  return {
    title: tenant.name,
    description,
    openGraph: {
      type: "website",
      title: tenant.name,
      siteName: tenant.name,
      description,
      ...(logo && { images: [{ url: logo }] }),
    },
    twitter: {
      card: "summary",
      title: tenant.name,
      description,
      ...(logo && { images: [logo] }),
    },
    ...(logo && { icons: { icon: [{ url: logo }], apple: [{ url: logo }] } }),
  };
}

/** Storefront metadata for a request, or null when the request is not a known
 *  store's storefront — the caller then keeps the platform's own metadata. */
export async function getStorefrontMetadata(surface: string | null, slug: string | null): Promise<Metadata | null> {
  if (surface !== "storefront" || !slug) return null;
  const tenant = await getTenantBySlug(slug);
  return tenant ? buildStorefrontMetadata(tenant) : null;
}
