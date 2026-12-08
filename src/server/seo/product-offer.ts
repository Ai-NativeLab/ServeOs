import { cache } from "react";
import { and, asc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { productVariants, type Product } from "@/server/catalog/schema";
import { shownPrice, shownVariant } from "@/lib/storefront-price";

/**
 * What a product page offers (S8 F3, G2): the price the page shows, its stock
 * and the variant chosen. The page's structured data, its `og:price` and its
 * link-preview text all read this, and so does the product sheet's initial
 * choice (the page passes `variantId` to the sheet, so they never differ)
 * — the same rule (`shownVariant` / `shownPrice`) the catalog feeds
 * price by, so an ad's price, the rich result and the landing page agree.
 * Memoised per request so `generateMetadata` and the page share one read.
 */
export type ProductPageOffer = { price: number; inStock: boolean; variantId: string | null };

export const loadProductPageOffer = cache(async (tenantId: string, product: Product, requestedVariantId: string | null): Promise<ProductPageOffer> => {
  const variants = await withTenant(tenantId, (tx) => tx.select().from(productVariants)
    .where(and(eq(productVariants.productId, product.id), eq(productVariants.isActive, true)))
    .orderBy(asc(productVariants.sortOrder), asc(productVariants.id)));
  const candidates = variants.map((v) => ({ id: v.id, price: Number(v.price), inStock: v.stockQuantity === null || v.stockQuantity > 0 }));
  const chosen = shownVariant(candidates, requestedVariantId);
  return {
    price: shownPrice(Number(product.basePrice), chosen),
    inStock: chosen ? chosen.inStock : !product.trackStock || (product.stockQuantity ?? 0) > 0,
    variantId: chosen?.id ?? null,
  };
});
