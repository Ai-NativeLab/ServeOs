import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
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

  it("adds VAT to the price when the store adds it at checkout, and not when prices include it", async () => {
    const s = await seedFeedStore("feed-vat");
    await setVatEnabled(s.tenant.id, true);
    await setPricesIncludeVat(s.tenant.id, false);
    let items = (await collectFeed(await loadFeedContext(s.tenant.id))).items;
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.price).toBe("114.00 EGP");
    await setPricesIncludeVat(s.tenant.id, true);
    items = (await collectFeed(await loadFeedContext(s.tenant.id))).items;
    expect(items.find((i) => i.id === s.eligible.margherita.id)!.price).toBe("100.00 EGP");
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
