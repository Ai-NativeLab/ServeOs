import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct, getPublishedMenu } from "@/server/catalog/service";
import { setBundleComponents } from "@/server/catalog/bundles";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getCheckoutPricing, setServiceChargeRate, setVatEnabled } from "@/server/tenancy/settings";
import { createPromotion, loadPromotionRules } from "@/server/promotions/service";
import { orderPromotions } from "@/server/promotions/schema";
import { computeCheckoutTotals } from "@/lib/order-totals";
import { seedFinishedGood, seedRecipeProduct } from "@/server/inventory/test-helpers";
import { onHand } from "@/server/inventory/service";
import { placeOrder, getOrder } from "./service";
import { orderItemBundles } from "./schema";
import { OutOfStockError } from "./errors";

// Conversion spec §3: a bundle is one cart line, recorded as its components.

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Meals", nameAr: "وجبات" });
  const make = async (nameEn: string, basePrice: string) => {
    const p = await createProduct(t.id, { nameEn, nameAr: `${nameEn}ع`, basePrice, categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    return p;
  };
  const burger = await make("Burger", "100");
  const fries = await make("Fries", "30");
  const cola = await make("Cola", "20");
  const combo = await make("Combo", "130");
  await setBundleComponents(t.id, combo.id, [
    { productId: burger.id, quantity: 1 }, { productId: fries.id, quantity: 1 }, { productId: cola.id, quantity: 2 },
  ], audit);
  await setVatEnabled(t.id, false);
  return { t, branch, cat, burger, fries, cola, combo };
}

const order = (branchId: string, lines: { productId: string; quantity: number }[], extra: Record<string, unknown> = {}) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Mona", customerPhone: "01012345678",
  lines: lines.map((l) => ({ ...l, selectedOptionIds: [] })), ...extra,
});

describe("placing a bundle", () => {
  it("records the components, with the bundle discount allocated across them by gross", async () => {
    const { t, branch, burger, fries, cola, combo } = await setup("bo-place");
    const res = await placeOrder(t.id, order(branch.id, [{ productId: combo.id, quantity: 2 }]));
    expect(res.total).toBe(260);
    const o = await getOrder(t.id, res.orderId);
    // Gross 2 × 170 = 340, bundle 260 → 80 off: 47.06 / 14.12 / 18.82.
    expect(o.items.map((i) => [i.productId, i.quantity, i.unitBasePrice, i.discountAmount, i.lineTotal])).toEqual([
      [burger.id, 2, "100", "47.06", "152.94"],
      [fries.id, 2, "30", "14.12", "45.88"],
      [cola.id, 4, "20", "18.82", "61.18"],
    ]);
    expect(o.subtotal).toBe("260.00");
    const groups = await withTenant(t.id, (tx) => tx.select().from(orderItemBundles).where(eq(orderItemBundles.orderId, res.orderId)));
    expect(groups.map((g) => [g.bundleProductId, g.bundleLine, g.bundleQuantity, g.nameEn, g.bundleDiscount])).toEqual([
      [combo.id, 0, 2, "Combo", "47.06"], [combo.id, 0, 2, "Combo", "14.12"], [combo.id, 0, 2, "Combo", "18.82"],
    ]);
    // itemIds stays aligned with the cart lines; the full mapping is itemIdsByLine.
    expect(res.itemIds).toHaveLength(1);
    expect(res.itemIdsByLine[0]).toHaveLength(3);
    expect(res.itemIds[0]).toBe(res.itemIdsByLine[0][0]);
  });

  it("sums component totals in whole piastres: a 15.30 bundle meets a 15.30 area minimum", async () => {
    const { t, branch, cat } = await setup("bo-cents");
    const make = async (nameEn: string, basePrice: string) => {
      const p = await createProduct(t.id, { nameEn, nameAr: nameEn, basePrice, categoryId: cat.id });
      await updateProduct(t.id, p.id, { isPublished: true });
      return p;
    };
    const [x, y, box] = [await make("Ten twenty", "10.20"), await make("Five ten", "5.10"), await make("Box", "15.30")];
    await setBundleComponents(t.id, box.id, [{ productId: x.id, quantity: 1 }, { productId: y.id, quantity: 1 }], audit);
    const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Zamalek", nameAr: "الزمالك", deliveryFee: "0", minOrderAmount: "15.30" });
    // 10.20 + 5.10 in floats is 15.299999999999999 — under the minimum.
    const res = await placeOrder(t.id, order(branch.id, [{ productId: box.id, quantity: 1 }], {
      fulfillmentType: "delivery", areaId: area.id, addressText: "3 Street",
    }));
    expect(res.total).toBe(15.3);
  });

  it("never charges more than the parts", async () => {
    const { t, branch, combo } = await setup("bo-parts");
    await updateProduct(t.id, combo.id, { basePrice: "500" });
    const res = await placeOrder(t.id, order(branch.id, [{ productId: combo.id, quantity: 1 }]));
    expect(res.total).toBe(170);
  });

  it("the storefront's one-line total equals the server's, with whole-cart and category offers live", async () => {
    const { t, branch, cat, burger, combo } = await setup("bo-equal");
    await setVatEnabled(t.id, true);
    await setServiceChargeRate(t.id, 12);
    const whole = await createPromotion(t.id, { nameEn: "All 12.5", type: "percentage", value: "12.5" }, audit);
    // Category scope reaches the plain burger line only — never the bundle.
    const scoped = await createPromotion(t.id, { nameEn: "Meals 10", type: "percentage", value: "10", categoryIds: [cat.id] }, audit);
    await createPromotion(t.id, { nameEn: "Coupon", code: "SEVENS77", type: "fixed", value: "7.77" }, audit);
    const menu = await getPublishedMenu(t.id, branch.id);
    const shown = menu.categories.flatMap((c) => c.products).find((p) => p.id === combo.id)!;
    const rules = await loadPromotionRules(t.id, { channel: "web", branchId: branch.id, couponCode: "SEVENS77" });
    const browser = computeCheckoutTotals({
      pricing: await getCheckoutPricing(t.id), rules,
      lines: [
        { productId: burger.id, unitPrice: 100, quantity: 1 },
        { productId: combo.id, unitPrice: shown.effectivePrice, quantity: 3, bundled: shown.bundle != null },
      ],
      context: { now: new Date(), timeZone: "Africa/Cairo", channel: "web", branchId: branch.id, deliveryFee: 0, couponCode: "SEVENS77" },
    });
    const res = await placeOrder(t.id, order(branch.id, [{ productId: burger.id, quantity: 1 }, { productId: combo.id, quantity: 3 }], {
      couponCode: "SEVENS77", expectedTotal: browser.total,
      expectedPromotionIds: browser.promotions.applied.map((a) => a.promotionId),
    }));
    expect(res.total).toBe(browser.total);
    const recs = await withTenant(t.id, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, res.orderId)));
    const byId = Object.fromEntries(recs.map((r) => [r.promotionId, r.lineDiscount]));
    // The category offer reaches the plain burger line only, never the bundle.
    const scopedShown = browser.promotions.applied.find((a) => a.promotionId === scoped.id)!;
    expect(scopedShown.lineAmounts[1]).toBe(0);
    expect(Number(byId[scoped.id])).toBe(scopedShown.lineDiscount);
    expect(Number(byId[whole.id])).toBe(browser.promotions.applied.find((a) => a.promotionId === whole.id)!.lineDiscount);
  });

  it("deducts stock and recipes per component", async () => {
    const { t, branch, burger, cola, combo } = await setup("bo-stock");
    const colaStock = await seedFinishedGood(t.id, { branchId: branch.id, productId: cola.id, onHand: 10 });
    const recipe = await seedRecipeProduct(t.id, { branchId: branch.id, productId: burger.id, components: [{ nameEn: "Patty", qty: "1", uom: "each", onHand: 5 }] });
    await placeOrder(t.id, order(branch.id, [{ productId: combo.id, quantity: 2 }]));
    expect(await onHand(t.id, colaStock.itemId, colaStock.locationId)).toBe(6);
    expect(await onHand(t.id, recipe.itemIds[0], recipe.locationId)).toBe(3);
  });

  it("refuses online when a tracked component is sold out", async () => {
    const { t, branch, fries, combo } = await setup("bo-out");
    await updateProduct(t.id, fries.id, { trackStock: true, stockQuantity: 0 });
    await expect(placeOrder(t.id, order(branch.id, [{ productId: combo.id, quantity: 1 }]))).rejects.toBeInstanceOf(OutOfStockError);
  });

  it("a bundle line carries no options", async () => {
    const { t, branch, combo, burger } = await setup("bo-opts");
    await expect(placeOrder(t.id, {
      ...order(branch.id, []), lines: [{ productId: combo.id, quantity: 1, selectedOptionIds: [burger.id] }],
    })).rejects.toThrow();
  });
});
