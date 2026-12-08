import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { branchProductAvailability, modifierGroups, modifierOptions, products } from "@/server/catalog/schema";
import { branches } from "@/server/branches/schema";
import { eq } from "drizzle-orm";
import { setPricesIncludeVat, setVatEnabled } from "@/server/tenancy";
import { feedBatch, loadFeedContext } from "./catalog";
import { seedFeedStore, collectFeed } from "./test-helpers";

describe("feed catalog", () => {
  it("lists published items in active categories, one item per active variant, out of stock included", async () => {
    const s = await seedFeedStore("feed-cat");
    await setVatEnabled(s.tenant.id, false);
    const ctx = await loadFeedContext(s.tenant.id);
    const { items, skipped } = await collectFeed(ctx);

    const byId = new Map(items.map((i) => [i.id, i]));
    expect([...byId.keys()].sort()).toEqual([s.eligible.margherita.id, s.eligible.soldOut.id, s.eligible.small.id, s.eligible.large.id].sort());

    const m = byId.get(s.eligible.margherita.id)!;
    expect(m).toMatchObject({
      title: "Margherita", description: "Tomato & mozzarella", available: true, price: "100.00 EGP",
      brand: "Roma", productType: "Pizza", itemGroupId: null, salePrice: null,
      imageLink: "https://cdn.example.com/p.jpg",
    });
    expect(m.link).toMatch(/^http:\/\/feed-cat\.serveos\.localhost(:\d+)?\/p\/margherita\?lang=en$/);

    expect(byId.get(s.eligible.soldOut.id)).toMatchObject({ available: false, description: "Sold out", brand: "Roma Pizza" });
    expect(byId.get(s.eligible.small.id)).toMatchObject({ title: "Shirt – Small", price: "50.00 EGP", available: true, itemGroupId: s.shirt.id });
    expect(byId.get(s.eligible.large.id)).toMatchObject({ title: "Shirt – Large", price: "60.00 EGP", available: false, itemGroupId: s.shirt.id });

    expect(skipped.map((k) => [k.productId, k.reason]).sort()).toEqual([
      [s.skipped.rx.id, "prescription_only"],
      [s.skipped.noImage.id, "missing_image"],
      [s.skipped.free.id, "missing_price"],
      [s.skipped.cloth.id, "unit_priced"],
    ].sort());
  });

  it("writes the store's default language and links to that language's canonical URL", async () => {
    const s = await seedFeedStore("feed-ar", { defaultLocale: "ar" });
    const ctx = await loadFeedContext(s.tenant.id);
    const { items } = await collectFeed(ctx);
    const m = items.find((i) => i.id === s.eligible.margherita.id)!;
    expect(m.title).toBe("ar Margherita");
    expect(m.link).toMatch(/\?lang=ar$/);
    expect(items.find((i) => i.id === s.eligible.small.id)!.title).toBe("ar Shirt – صغير");
  });

  it("lists the price the storefront shows on the landing page, whether or not VAT is added at checkout", async () => {
    // One rule for the feed, the product page's structured data and og:price:
    // the price the shopper sees on the page the item links to. The storefront
    // shows the catalog price; VAT added at checkout is not on the page.
    const s = await seedFeedStore("feed-vat");
    await setVatEnabled(s.tenant.id, true);
    await setPricesIncludeVat(s.tenant.id, false);
    let items = (await collectFeed(await loadFeedContext(s.tenant.id))).items;
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.price).toBe("100.00 EGP");
    expect(items.find((i) => i.id === s.eligible.small.id)!.price).toBe("50.00 EGP");
    await setPricesIncludeVat(s.tenant.id, true);
    items = (await collectFeed(await loadFeedContext(s.tenant.id))).items;
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.price).toBe("100.00 EGP");
  });

  it("links a variant item to its product page with that variant chosen", async () => {
    const s = await seedFeedStore("feed-vlink");
    const { items } = await collectFeed(await loadFeedContext(s.tenant.id));
    expect(items.find((i) => i.id === s.eligible.small.id)!.link).toMatch(new RegExp(`/p/shirt\\?lang=en&variant=${s.eligible.small.id}$`));
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.link).toMatch(/\/p\/margherita\?lang=en$/);
  });

  it("skips, with a reason, a product unavailable at every branch and one whose price depends on a required priced choice", async () => {
    const s = await seedFeedStore("feed-skip2");
    const t = s.tenant.id;
    await withTenant(t, async (tx) => {
      const [b1] = await tx.insert(branches).values({ tenantId: t, name: "A" }).returning();
      const [b2] = await tx.insert(branches).values({ tenantId: t, name: "B" }).returning();
      // Off everywhere: skipped. Off at one branch only: still listed.
      await tx.insert(branchProductAvailability).values([
        { tenantId: t, branchId: b1.id, productId: s.eligible.soldOut.id, isAvailable: false },
        { tenantId: t, branchId: b2.id, productId: s.eligible.soldOut.id, isAvailable: false },
        { tenantId: t, branchId: b1.id, productId: s.eligible.margherita.id, isAvailable: false },
      ]);
      // A required size choice that changes the price: no single item price.
      const [size] = await tx.insert(modifierGroups).values({ tenantId: t, productId: s.eligible.margherita.id, nameEn: "Size", nameAr: "الحجم", required: true, minSelections: 1 }).returning();
      await tx.insert(modifierOptions).values([
        { tenantId: t, modifierGroupId: size.id, nameEn: "Small", nameAr: "صغير", priceDelta: "0" },
        { tenantId: t, modifierGroupId: size.id, nameEn: "Large", nameAr: "كبير", priceDelta: "20" },
      ]);
      // An optional priced extra does not change the item's own price: listed.
      const [extra] = await tx.insert(modifierGroups).values({ tenantId: t, productId: s.shirt.id, nameEn: "Gift wrap", nameAr: "تغليف" }).returning();
      await tx.insert(modifierOptions).values({ tenantId: t, modifierGroupId: extra.id, nameEn: "Wrap", nameAr: "تغليف", priceDelta: "5" });
    });
    const { items, skipped } = await collectFeed(await loadFeedContext(t));
    expect(items.map((i) => i.id).sort()).toEqual([s.eligible.small.id, s.eligible.large.id].sort());
    expect(skipped.filter((k) => k.reason === "unavailable" || k.reason === "requires_choice").map((k) => [k.productId, k.reason]).sort())
      .toEqual([[s.eligible.soldOut.id, "unavailable"], [s.eligible.margherita.id, "requires_choice"]].sort());
  });

  it("reads in keyset batches so a large catalog is never loaded at once", async () => {
    const s = await seedFeedStore("feed-batch");
    const ctx = await loadFeedContext(s.tenant.id);
    const first = await feedBatch(ctx, null, 3);
    expect(first.done).toBe(false);
    const second = await feedBatch(ctx, first.lastProductId, 3);
    const rest = await feedBatch(ctx, second.lastProductId, 3);
    expect(rest.done).toBe(true);
    const seen = [first, second, rest].flatMap((b) => [...b.items.map((i) => i.itemGroupId ?? i.id), ...b.skipped.map((k) => k.productId)]);
    // Every eligible or skipped product exactly once across the batches.
    const whole = await collectFeed(ctx);
    expect(new Set(seen)).toEqual(new Set([...whole.items.map((i) => i.itemGroupId ?? i.id), ...whole.skipped.map((k) => k.productId)]));
  });

  it("treats a relative image path as one on the store's own host", async () => {
    const s = await seedFeedStore("feed-img");
    await withTenant(s.tenant.id, (tx) => tx.update(products).set({ imageUrl: "/uploads/m.png" }).where(eq(products.id, s.eligible.margherita.id)));
    const { items } = await collectFeed(await loadFeedContext(s.tenant.id));
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.imageLink).toMatch(/^http:\/\/feed-img\.serveos\.localhost(:\d+)?\/uploads\/m\.png$/);
  });
});
