import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { categories, products, productVariants } from "@/server/catalog/schema";
import type { FeedItem } from "@/lib/feeds/format";
import { feedBatch, type FeedContext, type SkippedFeedItem } from "./catalog";

type ProductSeed = Partial<typeof products.$inferInsert> & { nameEn: string };

/**
 * A store with a fixture catalog covering every eligibility rule of the feed
 * (spec F4). Inserted directly so the fixture does not depend on plan quotas
 * or vertical capabilities.
 */
export async function seedFeedStore(slug: string, opts: { currency?: string; defaultLocale?: "ar" | "en"; status?: "active" | "suspended" } = {}) {
  const [tenant] = await db.insert(tenants).values({
    slug, name: "Roma Pizza", country: "EG", vertical: "pharmacy", status: opts.status ?? "active",
    currency: opts.currency ?? "EGP", defaultLocale: opts.defaultLocale ?? "en",
  }).returning();
  const img = "https://cdn.example.com/p.jpg";
  return withTenant(tenant.id, async (tx) => {
    const [cat] = await tx.insert(categories).values({ tenantId: tenant.id, nameEn: "Pizza", nameAr: "بيتزا" }).returning();
    const [hidden] = await tx.insert(categories).values({ tenantId: tenant.id, nameEn: "Hidden", nameAr: "مخفي", isActive: false }).returning();
    const add = async (p: ProductSeed, categoryId = cat.id) => {
      const [row] = await tx.insert(products).values({
        tenantId: tenant.id, categoryId, nameAr: `ar ${p.nameEn}`, basePrice: "100", imageUrl: img, isPublished: true, ...p,
      }).returning();
      return row;
    };
    const margherita = await add({ nameEn: "Margherita", descriptionEn: "Tomato & mozzarella", brand: "Roma" });
    const soldOut = await add({ nameEn: "Sold out", trackStock: true, stockQuantity: 0 });
    const shirt = await add({ nameEn: "Shirt" });
    const [small] = await tx.insert(productVariants).values({ tenantId: tenant.id, productId: shirt.id, nameEn: "Small", nameAr: "صغير", price: "50" }).returning();
    const [large] = await tx.insert(productVariants).values({ tenantId: tenant.id, productId: shirt.id, nameEn: "Large", nameAr: "كبير", price: "60", stockQuantity: 0 }).returning();
    await tx.insert(productVariants).values({ tenantId: tenant.id, productId: shirt.id, nameEn: "Retired", nameAr: "قديم", price: "70", isActive: false });
    const draft = await add({ nameEn: "Draft", isPublished: false });
    const inHidden = await add({ nameEn: "In hidden category" }, hidden.id);
    const rx = await add({ nameEn: "Antibiotic", requiresPrescription: true });
    const noImage = await add({ nameEn: "No image", imageUrl: null });
    const free = await add({ nameEn: "Free", basePrice: "0" });
    const cloth = await add({ nameEn: "Cloth", unitOfMeasure: "m" });
    return {
      tenant, cat,
      eligible: { margherita, soldOut, small, large },
      shirt,
      excluded: { draft, inHidden },
      skipped: { rx, noImage, free, cloth },
    };
  });
}

/** Every batch of a store's feed, gathered (tests only — generation streams batches). */
export async function collectFeed(ctx: FeedContext) {
  const items: FeedItem[] = [];
  const skipped: SkippedFeedItem[] = [];
  let after: string | null = null;
  for (;;) {
    const b = await feedBatch(ctx, after, 2);
    items.push(...b.items);
    skipped.push(...b.skipped);
    if (b.done) return { items, skipped };
    after = b.lastProductId;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The `g:` fields of each `<item>` of an RSS feed (tests only). */
export function parseRssItems(doc: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const [, body] of doc.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const fields: Record<string, string> = {};
    for (const [, k, v] of body.matchAll(/<g:([a-z_]+)>([^<]*)<\/g:\1>/g)) {
      fields[k] = v.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e]);
    }
    out.push(fields);
  }
  return out;
}
