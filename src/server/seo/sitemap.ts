import type { MetadataRoute } from "next";
import { and, asc, eq, exists } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { categories, products } from "@/server/catalog/schema";
import { categoryPath, productPath, sitemapUrls } from "@/lib/seo/urls";
import type { Locale } from "@/lib/i18n";

/** The sitemaps protocol's limit per file. */
export const SITEMAP_URL_LIMIT = 50_000;

/**
 * One store's sitemap (G2, S9): the home page, every active category that has
 * a published product, every published product in an active category — the
 * pages the storefront actually serves. Prescription-only medicines are left
 * out (they are not advertised). Every page is listed as its canonical URL in
 * each language (`?lang=ar`, `?lang=en`), each entry carrying the same ar / en
 * / x-default alternates as the page's own hreflang (`@/lib/seo/urls`, S8).
 *
 * The caller decides the tenant is live; this only reads its catalog. Capped
 * at the protocol limit in URLs (two per page): products past it are left out
 * (logged), categories and the home page always fit.
 */
const URLS_PER_PAGE = 2;

export async function buildStoreSitemap(tenantId: string, origin: string, defaultLocale: Locale, limit = SITEMAP_URL_LIMIT): Promise<MetadataRoute.Sitemap> {
  const pagesAllowed = Math.floor(limit / URLS_PER_PAGE);
  const { cats, prods } = await withTenant(tenantId, async (tx) => {
    const hasPublished = exists(tx.select({ one: products.id }).from(products)
      .where(and(eq(products.categoryId, categories.id), eq(products.isPublished, true))));
    const cats = await tx.select({ slug: categories.slug }).from(categories)
      .where(and(eq(categories.tenantId, tenantId), eq(categories.isActive, true), hasPublished))
      .orderBy(asc(categories.sortOrder), asc(categories.createdAt));
    const room = Math.max(0, pagesAllowed - 1 - cats.length);
    const prods = await tx.select({ slug: products.slug }).from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId))
      .where(and(
        eq(products.tenantId, tenantId), eq(products.isPublished, true), eq(categories.isActive, true),
        eq(products.requiresPrescription, false),
      ))
      .orderBy(asc(categories.sortOrder), asc(products.sortOrder), asc(products.createdAt))
      .limit(room + 1);
    return { cats, prods };
  });
  const room = Math.max(0, pagesAllowed - 1 - cats.length);
  if (prods.length > room) {
    console.warn("sitemap truncated at the protocol limit", { tenantId, limit });
  }
  const page = (path: string, changeFrequency: "daily" | "weekly", priority: number) =>
    sitemapUrls(origin, path, defaultLocale).map((e) => ({ ...e, changeFrequency, priority }));
  return [
    ...page("/", "daily", 1),
    ...cats.filter((c) => c.slug).flatMap((c) => page(categoryPath(c.slug), "weekly", 0.7)),
    ...prods.slice(0, room).filter((p) => p.slug).flatMap((p) => page(productPath(p.slug), "weekly", 0.8)),
  ];
}

/** robots.txt for each surface (G2, S10). */
export function robotsFor(surface: string | null, origin: string | null): MetadataRoute.Robots {
  if (surface === "storefront" && origin) {
    return {
      rules: { userAgent: "*", allow: "/", disallow: ["/checkout", "/order/", "/account", "/api/"] },
      sitemap: `${origin}/sitemap.xml`,
    };
  }
  if (surface === "dashboard" || surface === "admin") {
    return { rules: { userAgent: "*", disallow: "/" } };
  }
  return { rules: { userAgent: "*", allow: "/" } };
}
