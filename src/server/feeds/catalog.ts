import { and, asc, eq, gt, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { categories, products, productVariants } from "@/server/catalog/schema";
import { getTenantById } from "@/server/tenancy/service";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeOrderTotals, type CheckoutPricing } from "@/lib/order-totals";
import { buildTenantUrl } from "@/lib/urls";
import { productPath, withLang } from "@/lib/seo/urls";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { feedPrice, type FeedItem } from "@/lib/feeds/format";
import type { Locale } from "@/lib/i18n";

/**
 * What goes into a store's feed (spec F2–F4): the storefront's own published
 * catalog, read in keyset batches so a large store is never held in memory.
 */
export type FeedContext = {
  tenantId: string;
  storeName: string;
  /** The store host's origin (canonical storefront host, not the request's). */
  origin: string;
  locale: Locale;
  currency: string;
  pricing: CheckoutPricing;
};

export type FeedSkipReason = "prescription_only" | "unit_priced" | "missing_image" | "missing_price";
export type SkippedFeedItem = { productId: string; name: string; reason: FeedSkipReason };
export type FeedBatch = { items: FeedItem[]; skipped: SkippedFeedItem[]; lastProductId: string | null; done: boolean };

export const FEED_BATCH_SIZE = 500;

export async function loadFeedContext(tenantId: string): Promise<FeedContext> {
  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error("feed: unknown tenant");
  return {
    tenantId,
    storeName: tenant.name,
    origin: buildTenantUrl(tenant.slug),
    locale: tenant.defaultLocale === "en" ? "en" : "ar",
    currency: tenant.currency,
    pricing: await getCheckoutPricing(tenantId),
  };
}

/** The price a shopper pays for one unit, before delivery: VAT added when the
 *  store adds it at checkout (Google: prices include VAT outside the US and
 *  Canada). Service charge is not part of an item's price. */
function shopperPrice(ctx: FeedContext, amount: number): number {
  return computeOrderTotals({ ...ctx.pricing, serviceChargeRate: 0 }, amount, 0).total;
}

function imageFor(ctx: FeedContext, url: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return `${ctx.origin}${trimmed}`;
  return sanitizeHttpUrl(trimmed);
}

const pick = (locale: Locale, en: string | null, ar: string | null) =>
  (locale === "ar" ? (ar?.trim() || en?.trim()) : (en?.trim() || ar?.trim())) || "";

/**
 * One batch: up to `limit` published products in active categories with an id
 * after `afterId`, each turned into feed items (one per active variant) or a
 * skipped entry with its reason.
 */
export async function feedBatch(ctx: FeedContext, afterId: string | null, limit = FEED_BATCH_SIZE): Promise<FeedBatch> {
  const { rows, variants } = await withTenant(ctx.tenantId, async (tx) => {
    const rows = await tx.select({ product: products, categoryNameEn: categories.nameEn, categoryNameAr: categories.nameAr })
      .from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId))
      .where(and(
        eq(products.tenantId, ctx.tenantId), eq(products.isPublished, true), eq(categories.isActive, true),
        afterId ? gt(products.id, afterId) : undefined,
      ))
      .orderBy(asc(products.id))
      .limit(limit);
    const ids = rows.map((r) => r.product.id);
    const variants = ids.length === 0 ? [] : await tx.select().from(productVariants)
      .where(and(inArray(productVariants.productId, ids), eq(productVariants.isActive, true)))
      .orderBy(asc(productVariants.sortOrder), asc(productVariants.id));
    return { rows, variants };
  });

  const items: FeedItem[] = [];
  const skipped: SkippedFeedItem[] = [];
  for (const { product: p, categoryNameEn, categoryNameAr } of rows) {
    const name = pick(ctx.locale, p.nameEn, p.nameAr);
    const skip = (reason: FeedSkipReason) => skipped.push({ productId: p.id, name, reason });
    if (p.requiresPrescription) { skip("prescription_only"); continue; }
    if (p.unitOfMeasure && p.unitOfMeasure !== "each") { skip("unit_priced"); continue; }
    const image = imageFor(ctx, p.imageUrl);
    if (!image) { skip("missing_image"); continue; }
    if (!p.slug) continue; // the insert trigger always gives one; never list a URL-less item

    const own = variants.filter((v) => v.productId === p.id);
    const base = {
      description: pick(ctx.locale, p.descriptionEn, p.descriptionAr) || name,
      salePrice: null,
      link: withLang(ctx.origin, productPath(p.slug), ctx.locale),
      imageLink: image,
      brand: p.brand?.trim() || ctx.storeName,
      productType: pick(ctx.locale, categoryNameEn, categoryNameAr),
    };
    if (own.length === 0) {
      const amount = Number(p.basePrice);
      if (!(amount > 0)) { skip("missing_price"); continue; }
      items.push({
        ...base, id: p.id, title: name, itemGroupId: null,
        available: p.trackStock ? (p.stockQuantity ?? 0) > 0 : true,
        price: feedPrice(shopperPrice(ctx, amount), ctx.currency),
      });
      continue;
    }
    const priced = own.filter((v) => Number(v.price) > 0);
    if (priced.length === 0) { skip("missing_price"); continue; }
    for (const v of priced) {
      items.push({
        ...base, id: v.id, itemGroupId: p.id,
        title: `${name} – ${pick(ctx.locale, v.nameEn, v.nameAr)}`,
        available: v.stockQuantity === null || v.stockQuantity > 0,
        price: feedPrice(shopperPrice(ctx, Number(v.price)), ctx.currency),
      });
    }
  }
  const last = rows.at(-1)?.product.id ?? null;
  return { items, skipped, lastProductId: last, done: rows.length < limit };
}
