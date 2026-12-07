import type { MetadataRoute } from "next";
import { and, asc, eq, exists } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { categories, products } from "@/server/catalog/schema";
import { categoryPath, LANG_PARAM, productPath } from "@/lib/seo/urls";

/** The sitemaps protocol's limit per file. */
export const SITEMAP_URL_LIMIT = 50_000;

const alternates = (origin: string, path: string) => ({
  languages: { ar: `${origin}${path}?${LANG_PARAM}=ar`, en: `${origin}${path}?${LANG_PARAM}=en` },
});

/**
 * One store's sitemap (G2, S9): the home page, every active category that has
 * a published product, every published product in an active category — the
 * pages the storefront actually serves. Each URL lists both languages.
 *
 * The caller decides the tenant is live; this only reads its catalog. Capped
 * at the protocol limit: products past it are left out (logged), categories
 * and the home page always fit.
 */
export async function buildStoreSitemap(tenantId: string, origin: string, limit = SITEMAP_URL_LIMIT): Promise<MetadataRoute.Sitemap> {
  const { cats, prods } = await withTenant(tenantId, async (tx) => {
    const hasPublished = exists(tx.select({ one: products.id }).from(products)
      .where(and(eq(products.categoryId, categories.id), eq(products.isPublished, true))));
    const cats = await tx.select({ slug: categories.slug }).from(categories)
      .where(and(eq(categories.tenantId, tenantId), eq(categories.isActive, true), hasPublished))
      .orderBy(asc(categories.sortOrder), asc(categories.createdAt));
    const room = Math.max(0, limit - 1 - cats.length);
    const prods = await tx.select({ slug: products.slug }).from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId))
      .where(and(eq(products.tenantId, tenantId), eq(products.isPublished, true), eq(categories.isActive, true)))
      .orderBy(asc(categories.sortOrder), asc(products.sortOrder), asc(products.createdAt))
      .limit(room + 1);
    return { cats, prods };
  });
  const room = Math.max(0, limit - 1 - cats.length);
  if (prods.length > room) {
    console.warn("sitemap truncated at the protocol limit", { tenantId, limit });
  }
  return [
    { url: `${origin}/`, changeFrequency: "daily", priority: 1, alternates: alternates(origin, "/") },
    ...cats.filter((c) => c.slug).map((c) => ({
      url: `${origin}${categoryPath(c.slug)}`, changeFrequency: "weekly" as const, priority: 0.7,
      alternates: alternates(origin, categoryPath(c.slug)),
    })),
    ...prods.slice(0, room).filter((p) => p.slug).map((p) => ({
      url: `${origin}${productPath(p.slug)}`, changeFrequency: "weekly" as const, priority: 0.8,
      alternates: alternates(origin, productPath(p.slug)),
    })),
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
