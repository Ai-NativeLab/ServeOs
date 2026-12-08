import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, ne, or } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { branchProductAvailability, categories, modifierGroups, modifierOptions, products, productVariants } from "@/server/catalog/schema";
import { branches } from "@/server/branches/schema";
import { getTenantById } from "@/server/tenancy/service";
import { buildTenantUrl } from "@/lib/urls";
import { productPath, withLang } from "@/lib/seo/urls";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { shownPrice, VARIANT_PARAM } from "@/lib/storefront-price";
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
  /** The store's active branches: an item off at every one is not listed. */
  activeBranchIds: string[];
  /** Fingerprint of the store facts rendered into every item (name, host,
   *  language, currency): a change makes the stored feed stale at once. */
  contextKey: string;
};

export type FeedSkipReason =
  | "prescription_only" | "unit_priced" | "unavailable" | "requires_choice" | "missing_image" | "missing_price";
export type SkippedFeedItem = { productId: string; name: string; reason: FeedSkipReason };
export type FeedBatch = { items: FeedItem[]; skipped: SkippedFeedItem[]; lastProductId: string | null; done: boolean };

/** Products per catalog read. Small enough that the batch's variants stay a
 *  bounded handful of rows; chunk size is bounded separately (./generate). */
export const FEED_BATCH_SIZE = 100;

/** The store facts a feed renders into every item. */
export function feedContextKey(tenant: { name: string; slug: string; defaultLocale: string; currency: string }): string {
  return createHash("sha256").update(JSON.stringify([tenant.name, tenant.slug, tenant.defaultLocale, tenant.currency])).digest("base64url");
}

export async function loadFeedContext(tenantId: string): Promise<FeedContext> {
  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new Error("feed: unknown tenant");
  const active = await withTenant(tenantId, (tx) => tx.select({ id: branches.id }).from(branches)
    .where(and(eq(branches.tenantId, tenantId), eq(branches.isActive, true))));
  return {
    tenantId,
    storeName: tenant.name,
    origin: buildTenantUrl(tenant.slug),
    locale: tenant.defaultLocale === "en" ? "en" : "ar",
    currency: tenant.currency,
    activeBranchIds: active.map((b) => b.id),
    contextKey: feedContextKey(tenant),
  };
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
  const { rows, variants, offEverywhere, pricedChoice } = await withTenant(ctx.tenantId, async (tx) => {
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
    if (ids.length === 0) return { rows, variants: [], offEverywhere: new Set<string>(), pricedChoice: new Set<string>() };
    const variants = await tx.select().from(productVariants)
      .where(and(inArray(productVariants.productId, ids), eq(productVariants.isActive, true)))
      .orderBy(asc(productVariants.sortOrder), asc(productVariants.id));
    // Off at every active branch: the storefront offers it nowhere.
    const offEverywhere = new Set<string>();
    if (ctx.activeBranchIds.length > 0) {
      const off = await tx.select({ productId: branchProductAvailability.productId, branchId: branchProductAvailability.branchId })
        .from(branchProductAvailability)
        .where(and(
          inArray(branchProductAvailability.productId, ids), inArray(branchProductAvailability.branchId, ctx.activeBranchIds),
          eq(branchProductAvailability.isAvailable, false),
        ));
      const count = new Map<string, number>();
      for (const o of off) count.set(o.productId, (count.get(o.productId) ?? 0) + 1);
      for (const [productId, n] of count) if (n >= ctx.activeBranchIds.length) offEverywhere.add(productId);
    }
    // A required choice with a priced option: the item has no one price.
    const priced = await tx.select({ productId: modifierGroups.productId }).from(modifierGroups)
      .innerJoin(modifierOptions, eq(modifierOptions.modifierGroupId, modifierGroups.id))
      .where(and(
        inArray(modifierGroups.productId, ids),
        or(eq(modifierGroups.required, true), gt(modifierGroups.minSelections, 0)),
        ne(modifierOptions.priceDelta, "0"),
      ));
    return { rows, variants, offEverywhere, pricedChoice: new Set(priced.map((p) => p.productId)) };
  });

  const items: FeedItem[] = [];
  const skipped: SkippedFeedItem[] = [];
  for (const { product: p, categoryNameEn, categoryNameAr } of rows) {
    const name = pick(ctx.locale, p.nameEn, p.nameAr);
    const skip = (reason: FeedSkipReason) => skipped.push({ productId: p.id, name, reason });
    if (p.requiresPrescription) { skip("prescription_only"); continue; }
    if (p.unitOfMeasure && p.unitOfMeasure !== "each") { skip("unit_priced"); continue; }
    if (offEverywhere.has(p.id)) { skip("unavailable"); continue; }
    if (pricedChoice.has(p.id)) { skip("requires_choice"); continue; }
    const image = imageFor(ctx, p.imageUrl);
    if (!image) { skip("missing_image"); continue; }
    if (!p.slug) continue; // the insert trigger always gives one; never list a URL-less item

    const own = variants.filter((v) => v.productId === p.id);
    const page = withLang(ctx.origin, productPath(p.slug), ctx.locale);
    const base = {
      description: pick(ctx.locale, p.descriptionEn, p.descriptionAr) || name,
      salePrice: null,
      imageLink: image,
      brand: p.brand?.trim() || ctx.storeName,
      productType: pick(ctx.locale, categoryNameEn, categoryNameAr),
    };
    if (own.length === 0) {
      const amount = shownPrice(Number(p.basePrice), null);
      if (!(amount > 0)) { skip("missing_price"); continue; }
      items.push({
        ...base, id: p.id, title: name, itemGroupId: null, link: page,
        available: p.trackStock ? (p.stockQuantity ?? 0) > 0 : true,
        price: feedPrice(amount, ctx.currency),
      });
      continue;
    }
    const priced = own.filter((v) => Number(v.price) > 0);
    if (priced.length === 0) { skip("missing_price"); continue; }
    for (const v of priced) {
      items.push({
        ...base, id: v.id, itemGroupId: p.id,
        title: `${name} – ${pick(ctx.locale, v.nameEn, v.nameAr)}`,
        // The product page with this variant chosen: the price it shows is this one.
        link: `${page}&${VARIANT_PARAM}=${encodeURIComponent(v.id)}`,
        available: v.stockQuantity === null || v.stockQuantity > 0,
        price: feedPrice(shownPrice(Number(p.basePrice), { price: Number(v.price) }), ctx.currency),
      });
    }
  }
  const last = rows.at(-1)?.product.id ?? null;
  return { items, skipped, lastProductId: last, done: rows.length < limit };
}
