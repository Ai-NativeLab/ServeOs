import { cache } from "react";
import { and, asc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { categories, products, type Category, type Product } from "@/server/catalog/schema";
import { resolveCatalogSlug } from "./slugs";

/**
 * What a product or category URL resolves to (G2): the published item, a
 * redirect to its current slug, or nothing. Only PUBLISHED products in an
 * ACTIVE category are pages — exactly what the storefront menu shows.
 * Memoised per request so `generateMetadata` and the page share one read.
 */
export type PageResolution<T> = { status: "ok"; item: T } | { status: "redirect"; slug: string } | { status: "missing" };

export type ProductPageData = { product: Product; category: Category };

export const loadProductPage = cache(async (tenantId: string, slug: string): Promise<PageResolution<ProductPageData>> => {
  const resolved = await resolveCatalogSlug(tenantId, "product", slug);
  if (!resolved) return { status: "missing" };
  if (resolved.kind === "redirect") return { status: "redirect", slug: resolved.slug };
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ product: products, category: categories }).from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId))
      .where(and(eq(products.id, resolved.id), eq(products.isPublished, true), eq(categories.isActive, true)))
      .limit(1));
  return row ? { status: "ok", item: row } : { status: "missing" };
});

export type CategoryPageData = { category: Category; products: Product[] };

export const loadCategoryPage = cache(async (tenantId: string, slug: string): Promise<PageResolution<CategoryPageData>> => {
  const resolved = await resolveCatalogSlug(tenantId, "category", slug);
  if (!resolved) return { status: "missing" };
  if (resolved.kind === "redirect") return { status: "redirect", slug: resolved.slug };
  return withTenant(tenantId, async (tx) => {
    const [category] = await tx.select().from(categories)
      .where(and(eq(categories.id, resolved.id), eq(categories.isActive, true))).limit(1);
    if (!category) return { status: "missing" } as const;
    const items = await tx.select().from(products)
      .where(and(eq(products.categoryId, category.id), eq(products.isPublished, true)))
      .orderBy(asc(products.sortOrder));
    // A category with nothing to buy is not a page worth a URL.
    if (items.length === 0) return { status: "missing" } as const;
    return { status: "ok", item: { category, products: items } } as const;
  });
});
