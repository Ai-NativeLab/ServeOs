import { headers } from "next/headers";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { isTenantServable } from "@/server/tenancy";
import { requestOrigin } from "@/lib/seo/urls";
import type { Tenant } from "@/server/tenancy/schema";

/** The storefront request a product or category page is serving: the live
 *  store, the language rendered, the store's default language (x-default)
 *  and the origin it was served on — or null. */
export async function storefrontRequest(): Promise<{
  slug: string; tenant: Tenant; locale: "en" | "ar"; defaultLocale: "en" | "ar"; origin: string;
} | null> {
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  if (h.get("x-surface") !== "storefront" || !slug) return null;
  const tenant = await getRequestTenantBySlug(slug);
  const origin = requestOrigin(h.get("host"), h.get("x-forwarded-proto"));
  if (!tenant || !isTenantServable(tenant) || !origin) return null;
  return {
    slug, tenant, origin,
    locale: h.get("x-locale") === "ar" ? "ar" : "en",
    defaultLocale: tenant.defaultLocale === "en" ? "en" : "ar",
  };
}
