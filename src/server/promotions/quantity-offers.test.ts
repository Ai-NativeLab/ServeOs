import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { productVariants } from "@/server/catalog/schema";
import { setBundleComponents } from "@/server/catalog/bundles";
import { getCheckoutPricing, setServiceChargeRate, setVatEnabled } from "@/server/tenancy/settings";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { computeCheckoutTotals } from "@/lib/order-totals";
import { createPromotion, updatePromotion, setPromotionStatus, loadPromotionRules, normalizePromotionInput } from "./service";
import { orderPromotions } from "./schema";
import { PromotionValidationError } from "./errors";

// Conversion spec §2: quantity offers are promotions of type quantity_tiers.

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Drinks", nameAr: "مشروبات" });
  const juice = await createProduct(t.id, { nameEn: "Juice", nameAr: "عصير", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, juice.id, { isPublished: true });
  const water = await createProduct(t.id, { nameEn: "Water", nameAr: "مياه", basePrice: "10", categoryId: cat.id });
  await updateProduct(t.id, water.id, { isPublished: true });
  await setVatEnabled(t.id, false);
  return { t, branch, cat, juice, water };
}

const percentTiers = [{ minQuantity: 2, kind: "percent" as const, value: "10" }, { minQuantity: 3, kind: "percent" as const, value: "15" }];

describe("quantity offer validation", () => {
  it("normalises tiers and refuses codes, categories, an empty scope and a bad ladder", () => {
    const ok = normalizePromotionInput({ nameEn: "Buy more", type: "quantity_tiers", productIds: [crypto.randomUUID()], tiers: percentTiers });
    expect(ok.tiers).toEqual([{ minQuantity: 2, kind: "percent", value: "10.00" }, { minQuantity: 3, kind: "percent", value: "15.00" }]);
    expect(ok.value).toBeNull();
    const bad = (over: Record<string, unknown>) => () => normalizePromotionInput({
      nameEn: "x", type: "quantity_tiers", productIds: [crypto.randomUUID()], tiers: percentTiers, ...over,
    });
    expect(bad({ code: "TIERCODE" })).toThrow(PromotionValidationError);
    expect(bad({ productIds: [] })).toThrow(PromotionValidationError);
    expect(bad({ categoryIds: [crypto.randomUUID()] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 1, kind: "percent", value: "10" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 3, kind: "percent", value: "10" }, { minQuantity: 2, kind: "percent", value: "15" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 2, kind: "percent", value: "15" }, { minQuantity: 3, kind: "percent", value: "10" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 2, kind: "percent", value: "10" }, { minQuantity: 3, kind: "unit_price", value: "80" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 2, kind: "percent", value: "101" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: [{ minQuantity: 2, kind: "unit_price", value: "90" }, { minQuantity: 3, kind: "unit_price", value: "95" }] })).toThrow(PromotionValidationError);
    expect(bad({ tiers: Array.from({ length: 6 }, (_, i) => ({ minQuantity: i + 2, kind: "percent", value: String(i + 1) })) })).toThrow(PromotionValidationError);
  });

  it("a unit-price offer needs one product without variants, priced above every tier", async () => {
    const { t, juice, water } = await setup("qo-unit");
    const unit = (productIds: string[], value = "90") => ({ nameEn: "Two for 180", type: "quantity_tiers" as const, productIds, tiers: [{ minQuantity: 2, kind: "unit_price" as const, value }] });
    await expect(createPromotion(t.id, unit([juice.id, water.id]), audit)).rejects.toBeInstanceOf(PromotionValidationError);
    await expect(createPromotion(t.id, unit([juice.id], "100"), audit)).rejects.toBeInstanceOf(PromotionValidationError);
    await withTenant(t.id, (tx) => tx.insert(productVariants).values({ tenantId: t.id, productId: water.id, nameEn: "1L", nameAr: "١ لتر", price: "10" }));
    await expect(createPromotion(t.id, unit([water.id], "8"), audit)).rejects.toBeInstanceOf(PromotionValidationError);
    const p = await createPromotion(t.id, unit([juice.id]), audit);
    expect(p.tiers).toEqual([{ minQuantity: 2, kind: "unit_price", value: "90.00" }]);
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.created");
  });

  it("one live quantity offer per product: a second is refused on create, edit and resume", async () => {
    const { t, juice, water } = await setup("qo-overlap");
    const first = await createPromotion(t.id, { nameEn: "A", type: "quantity_tiers", productIds: [juice.id], tiers: percentTiers }, audit);
    await expect(createPromotion(t.id, { nameEn: "B", type: "quantity_tiers", productIds: [juice.id, water.id], tiers: percentTiers }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    const other = await createPromotion(t.id, { nameEn: "C", type: "quantity_tiers", productIds: [water.id], tiers: percentTiers }, audit);
    await expect(updatePromotion(t.id, other.id, { nameEn: "C", type: "quantity_tiers", productIds: [water.id, juice.id], tiers: percentTiers }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    // A paused one does not block; resuming it while the first is live does.
    await setPromotionStatus(t.id, first.id, "paused", audit);
    const second = await createPromotion(t.id, { nameEn: "D", type: "quantity_tiers", productIds: [juice.id], tiers: percentTiers }, audit);
    await expect(setPromotionStatus(t.id, first.id, "active", audit)).rejects.toBeInstanceOf(PromotionValidationError);
    expect(second.status).toBe("active");
  });
});

describe("quantity offer rules and placement", () => {
  it("a unit-price tier loads as an amount off each unit against the base price", async () => {
    const { t, juice } = await setup("qo-load");
    await createPromotion(t.id, { nameEn: "Bulk", type: "quantity_tiers", productIds: [juice.id], tiers: [{ minQuantity: 2, kind: "unit_price", value: "90" }, { minQuantity: 4, kind: "unit_price", value: "85" }] }, audit);
    const [rule] = await loadPromotionRules(t.id, { channel: "web" });
    expect(rule.tiers).toEqual([{ minQuantity: 2, kind: "amount_off", value: "10.00" }, { minQuantity: 4, kind: "amount_off", value: "15.00" }]);
    // The base price moves; the tier price holds.
    await updateProduct(t.id, juice.id, { basePrice: "120" });
    const [again] = await loadPromotionRules(t.id, { channel: "web" });
    expect(again.tiers?.[0]).toEqual({ minQuantity: 2, kind: "amount_off", value: "30.00" });
  });

  it("placeOrder applies the tier onto the lines and agrees with the browser's total", async () => {
    const { t, branch, juice, water } = await setup("qo-place");
    await setVatEnabled(t.id, true);
    await setServiceChargeRate(t.id, 12);
    const offer = await createPromotion(t.id, { nameEn: "Buy more", nameAr: "اشترِ أكثر", type: "quantity_tiers", productIds: [juice.id], tiers: percentTiers }, audit);
    const rules = await loadPromotionRules(t.id, { channel: "web", branchId: branch.id });
    const lines = [{ productId: juice.id, quantity: 3 }, { productId: water.id, quantity: 2 }];
    const browser = computeCheckoutTotals({
      pricing: await getCheckoutPricing(t.id), rules,
      lines: [{ productId: juice.id, unitPrice: 100, quantity: 3 }, { productId: water.id, unitPrice: 10, quantity: 2 }],
      context: { now: new Date(), timeZone: "Africa/Cairo", channel: "web", branchId: branch.id, deliveryFee: 0 },
    });
    const res = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: lines.map((l) => ({ ...l, selectedOptionIds: [] })),
      expectedTotal: browser.total, expectedPromotionIds: [offer.id],
    });
    expect(res.total).toBe(browser.total);
    const o = await getOrder(t.id, res.orderId);
    expect(o.items.map((i) => [i.discountAmount, i.lineTotal])).toEqual([["45.00", "255.00"], ["0.00", "20.00"]]);
    const [rec] = await withTenant(t.id, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, res.orderId)));
    expect(rec).toMatchObject({ type: "quantity_tiers", lineDiscount: "45.00", promotionId: offer.id });
  });

  it("a tenant without quantity offers prices exactly as before", async () => {
    const { t, branch, juice } = await setup("qo-none");
    const res = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId: juice.id, quantity: 3, selectedOptionIds: [] }],
    });
    expect(res.total).toBe(300);
  });
});

describe("offers that could never reach a bundle line (review #237)", () => {
  it("refuses a quantity offer or a product-scoped offer whose target is a bundle product, on create and on update", async () => {
    const { t, cat, juice, water } = await setup("qo-bundle");
    const box = await createProduct(t.id, { nameEn: "Box", nameAr: "علبة", basePrice: "100", categoryId: cat.id });
    await updateProduct(t.id, box.id, { isPublished: true });
    await setBundleComponents(t.id, box.id, [{ productId: juice.id, quantity: 1 }, { productId: water.id, quantity: 1 }], audit);
    await expect(createPromotion(t.id, { nameEn: "Q", type: "quantity_tiers", productIds: [box.id], tiers: percentTiers }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    await expect(createPromotion(t.id, { nameEn: "P", type: "percentage", value: "10", productIds: [box.id] }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    await expect(createPromotion(t.id, { nameEn: "B", type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, productIds: [box.id] }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    const plain = await createPromotion(t.id, { nameEn: "P", type: "percentage", value: "10", productIds: [juice.id] }, audit);
    await expect(updatePromotion(t.id, plain.id, { nameEn: "P", type: "percentage", value: "10", productIds: [juice.id, box.id] }, audit))
      .rejects.toBeInstanceOf(PromotionValidationError);
    // A whole-cart offer still reaches the bundle: nothing to refuse.
    await expect(createPromotion(t.id, { nameEn: "All", type: "percentage", value: "5" }, audit)).resolves.toBeTruthy();
  });
});

describe("one live quantity offer per product, under concurrency (review #237)", () => {
  it("two offers for the same product saved at once: exactly one is kept", async () => {
    const { t, juice } = await setup("qo-race");
    const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) =>
      createPromotion(t.id, { nameEn: `Q${n}`, type: "quantity_tiers", productIds: [juice.id], tiers: percentTiers }, audit)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(PromotionValidationError);
    }
  });
});
