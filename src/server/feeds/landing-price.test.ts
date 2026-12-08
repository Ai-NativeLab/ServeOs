import { describe, it, expect } from "vitest";
import { setPricesIncludeVat, setVatEnabled } from "@/server/tenancy";
import { loadProductPage } from "@/server/seo/pages";
import { loadProductPageOffer } from "@/server/seo/product-offer";
import { productOfferData } from "@/lib/seo/json-ld";
import { feedPrice } from "@/lib/feeds/format";
import { loadFeedContext } from "./catalog";
import { collectFeed, seedFeedStore } from "./test-helpers";

/**
 * S8 F3: one price rule. Every feed item's price is the price the page it
 * links to shows — the same number that page puts in its Product / Offer
 * structured data and its `og:price` — VAT added at checkout or not, simple
 * item or variant.
 */
describe("feed price and landing page agree", () => {
  it.each([
    ["VAT added at checkout", false],
    ["prices include VAT", true],
  ])("lists every item at the price its landing page shows (%s)", async (_label, includeVat) => {
    const s = await seedFeedStore(`feed-agree-${includeVat ? "incl" : "add"}`);
    const t = s.tenant.id;
    await setVatEnabled(t, true);
    await setPricesIncludeVat(t, includeVat);
    const ctx = await loadFeedContext(t);
    const { items } = await collectFeed(ctx);
    expect(items.length).toBe(4);

    for (const item of items) {
      const url = new URL(item.link);
      const slug = url.pathname.replace(/^\/p\//, "");
      const page = await loadProductPage(t, slug);
      if (page.status !== "ok") throw new Error(`${item.id}: landing page ${page.status}`);
      const shown = await loadProductPageOffer(t, page.item.product, url.searchParams.get("variant"));

      expect(feedPrice(shown.price, ctx.currency), `${item.title}: page price`).toBe(item.price);
      expect(shown.inStock, `${item.title}: page stock`).toBe(item.available);
      expect(shown.variantId, `${item.title}: variant chosen on arrival`).toBe(item.itemGroupId ? item.id : null);

      const ld = productOfferData({
        name: item.title, description: null, url: item.link, image: null, price: shown.price, currency: ctx.currency,
        inStock: shown.inStock, brand: null, sku: null, storeName: ctx.storeName, requiresPrescription: false,
      })!;
      const offers = ld.offers as { price: string; priceCurrency: string };
      expect(`${offers.price} ${offers.priceCurrency}`, `${item.title}: structured data`).toBe(item.price);
    }
  });
});
