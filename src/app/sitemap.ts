import type { MetadataRoute } from "next";
import { storefrontRequest } from "./_components/storefront/storefront-request";
import { buildStoreSitemap } from "@/server/seo/sitemap";

/**
 * `/sitemap.xml` on every host (G2). A store's host lists its own live catalog;
 * an unknown, suspended or not-yet-live store and every other surface list
 * nothing. Reading the request host makes this dynamic, as each store needs.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const req = await storefrontRequest();
  if (!req) return [];
  return buildStoreSitemap(req.tenant.id, req.origin, req.defaultLocale);
}
