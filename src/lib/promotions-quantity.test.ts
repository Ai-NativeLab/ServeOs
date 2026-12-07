import { describe, it, expect } from "vitest";
import { evaluatePromotions, sanitizeAppliedPromotions, type PromotionLine } from "./promotions";
import { computeCheckoutTotals } from "./order-totals";
import { liveQuantityTiers, type PromotionRule } from "./promotion-rules";

// Spec: docs/moai/specs/2026-12-08-conversion-tools-design.md §1–§2.

let seq = 0;
function rule(over: Partial<PromotionRule>): PromotionRule {
  seq += 1;
  return {
    id: over.id ?? `00000000-0000-0000-0000-${String(seq).padStart(12, "0")}`,
    nameEn: "P", nameAr: "ع", code: null, type: "percentage", value: "10",
    buyQuantity: null, getQuantity: null, productIds: null, getProductIds: null, branchIds: null,
    channels: ["web", "whatsapp", "pos"], minSubtotal: null, startsAt: null, endsAt: null, schedule: null,
    status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null,
    ...over,
  };
}
const tiers = (productIds: string[], t: PromotionRule["tiers"], over: Partial<PromotionRule> = {}) =>
  rule({ type: "quantity_tiers", value: null, productIds, tiers: t, ...over });
const pct = (minQuantity: number, value: string) => ({ minQuantity, kind: "percent" as const, value });
const off = (minQuantity: number, value: string) => ({ minQuantity, kind: "amount_off" as const, value });
const line = (productId: string, unitPrice: number, quantity: number, extra: Partial<PromotionLine> = {}): PromotionLine =>
  ({ productId, unitPrice, quantity, lineTotal: Math.round(unitPrice * quantity * 100) / 100, ...extra });
const ctx = { now: new Date("2026-12-07T10:00:00Z"), timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b1", deliveryFee: 0 };

describe("quantity offers (percent tiers)", () => {
  const offer = tiers(["a"], [pct(2, "10"), pct(3, "15")]);

  it("below the first tier takes nothing", () => {
    const r = evaluatePromotions([offer], [line("a", 100, 1)], ctx);
    expect(r.discountTotal).toBe(0);
    expect(r.applied).toEqual([]);
  });

  it("the highest tier reached applies to every unit of the product", () => {
    expect(evaluatePromotions([offer], [line("a", 100, 2)], ctx).discountTotal).toBe(20);
    expect(evaluatePromotions([offer], [line("a", 100, 3)], ctx).discountTotal).toBe(45);
    expect(evaluatePromotions([offer], [line("a", 100, 7)], ctx).discountTotal).toBe(105);
  });

  it("counts the product across lines (modifier choices, variants) and allocates by remaining", () => {
    const r = evaluatePromotions([offer], [line("a", 100, 1), line("b", 50, 4), line("a", 120, 1)], ctx);
    // 2 units of a → 10% of 220 = 22.00, split 10.00 / 12.00; b untouched.
    expect(r.lineDiscounts).toEqual([10, 0, 12]);
    expect(r.applied[0]).toMatchObject({ type: "quantity_tiers", lineDiscount: 22 });
  });

  it("judges each listed product by its own quantity", () => {
    const both = tiers(["a", "b"], [pct(2, "10")]);
    const r = evaluatePromotions([both], [line("a", 100, 2), line("b", 50, 1)], ctx);
    expect(r.lineDiscounts).toEqual([20, 0]);
  });

  it("rounds once per product, half up", () => {
    // 10% of 3 × 3.35 = 1.005 → 1.01
    const r = evaluatePromotions([tiers(["a"], [pct(3, "10")])], [line("a", 3.35, 3)], ctx);
    expect(r.discountTotal).toBe(1.01);
  });
});

describe("quantity offers (unit-price tiers, resolved to an amount off each unit)", () => {
  it("takes the amount off every unit, capped at what the line has left", () => {
    const r = evaluatePromotions([tiers(["a"], [off(2, "10"), off(3, "15")])], [line("a", 100, 3)], ctx);
    expect(r.discountTotal).toBe(45);
    const capped = evaluatePromotions([tiers(["a"], [off(2, "500")])], [line("a", 100, 2)], ctx);
    expect(capped.discountTotal).toBe(200);
  });

  it("modifiers keep their price on top of the tier price", () => {
    // base 100 + 20 of modifiers, tier price 90 → 10 off each unit: 110 each.
    const r = evaluatePromotions([tiers(["a"], [off(2, "10")])], [line("a", 120, 2)], ctx);
    expect(r.lineDiscounts).toEqual([20]);
  });
});

describe("quantity offers in the stacking order (step after buy X get Y)", () => {
  it("runs after buy X get Y: a rewarded unit is never discounted twice, but it counts toward the tier", () => {
    const b2g1 = rule({ type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, value: "100", productIds: ["a"] });
    const percent = tiers(["a"], [pct(3, "10")]);
    // 3 × 100: one free (100), then 10% of the 200 left = 20 → pays 180.
    expect(evaluatePromotions([percent, b2g1], [line("a", 100, 3)], ctx).discountTotal).toBe(120);
    const unit = tiers(["a"], [off(3, "10")]);
    // Unit tier: the 2 paid units lose 10 each → pays 180 as well.
    expect(evaluatePromotions([unit, b2g1], [line("a", 100, 3)], ctx).discountTotal).toBe(120);
  });

  it("runs before the percentage offers and the coupon, which take from what it left", () => {
    const q = tiers(["a"], [pct(2, "10")]);
    const all = rule({ type: "percentage", value: "50" });
    const coupon = rule({ type: "fixed", value: "5", code: "FIVEOFF" });
    // 200 → quantity 20 → 180 → 50% = 90 → 90 → coupon 5 → 85.
    const r = evaluatePromotions([all, coupon, q], [line("a", 100, 2)], { ...ctx, couponCode: "fiveoff" });
    expect(r.applied.map((a) => [a.type, a.lineDiscount])).toEqual([["quantity_tiers", 20], ["percentage", 90], ["fixed", 5]]);
  });

  it("thresholds still read the merchandise subtotal before any promotion", () => {
    const q = tiers(["a"], [pct(2, "50")]);
    const threshold = rule({ type: "fixed", value: "10", minSubtotal: "200" });
    const r = evaluatePromotions([q, threshold], [line("a", 100, 2)], ctx);
    expect(r.applied.map((a) => a.type)).toEqual(["quantity_tiers", "fixed"]);
  });

  it("one quantity offer per product: the lower id wins, the other skips that product", () => {
    const first = tiers(["a", "b"], [pct(2, "10")], { id: "00000000-0000-0000-0000-00000000000a" });
    const second = tiers(["a"], [pct(2, "50")], { id: "00000000-0000-0000-0000-00000000000b" });
    const r = evaluatePromotions([second, first], [line("a", 100, 2), line("b", 10, 2)], ctx);
    expect(r.applied).toHaveLength(1);
    expect(r.applied[0].promotionId).toBe(first.id);
    expect(r.discountTotal).toBe(22);
  });

  it("is never a coupon: a quantity offer carrying a code is ignored", () => {
    const r = evaluatePromotions([tiers(["a"], [pct(2, "10")], { code: "TIERS1" })], [line("a", 100, 2)], { ...ctx, couponCode: "TIERS1" });
    expect(r.discountTotal).toBe(0);
    expect(r.coupon).toMatchObject({ status: "rejected" });
  });

  it("a paused or out-of-window offer takes nothing", () => {
    const r = evaluatePromotions([tiers(["a"], [pct(2, "10")], { status: "paused" })], [line("a", 100, 2)], ctx);
    expect(r.discountTotal).toBe(0);
  });
});

describe("bundle lines (bundled: true) and promotions", () => {
  it("a whole-cart percentage reaches a bundle line; a scoped rule, buy X get Y and a quantity offer never do", () => {
    const bundle = line("bundle", 150, 1, { bundled: true });
    const whole = rule({ type: "percentage", value: "10" });
    expect(evaluatePromotions([whole], [bundle], ctx).discountTotal).toBe(15);
    expect(evaluatePromotions([rule({ type: "percentage", value: "10", productIds: ["bundle"] })], [bundle], ctx).discountTotal).toBe(0);
    expect(evaluatePromotions([rule({ type: "buy_x_get_y", buyQuantity: 1, getQuantity: 1, value: "100" })], [line("bundle", 150, 2, { bundled: true })], ctx).discountTotal).toBe(0);
    expect(evaluatePromotions([tiers(["bundle"], [pct(2, "10")])], [line("bundle", 150, 2, { bundled: true })], ctx).discountTotal).toBe(0);
  });

  it("one bundle line and its expanded components reach the same total under whole-cart rules", () => {
    const rules = [rule({ type: "percentage", value: "12.5" }), rule({ type: "fixed", value: "7.77", code: "SEVENS" })];
    const pricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 12 };
    const c = { ...ctx, couponCode: "sevens" };
    const asOne = computeCheckoutTotals({ pricing, rules, context: c, lines: [
      { productId: "x", unitPrice: 33.33, quantity: 2 },
      { productId: "bundle", unitPrice: 149.99, quantity: 2, bundled: true },
    ] });
    // The bundle (2 × 149.99 = 299.98) as its components: 2 × (100 + 60 + 2 × 15)
    // = 380 gross, less a 80.02 bundle discount carried as each line's discount.
    const asParts = computeCheckoutTotals({ pricing, rules, context: c, lines: [
      { productId: "x", unitPrice: 33.33, quantity: 2 },
      { productId: "p1", unitPrice: 100, quantity: 2, discountAmount: 42.12, bundled: true },
      { productId: "p2", unitPrice: 60, quantity: 2, discountAmount: 25.27, bundled: true },
      { productId: "p3", unitPrice: 15, quantity: 4, discountAmount: 12.63, bundled: true },
    ] });
    expect(asParts.merchandiseSubtotal).toBe(asOne.merchandiseSubtotal);
    expect(asParts.promotions.discountTotal).toBe(asOne.promotions.discountTotal);
    expect(asParts.total).toBe(asOne.total);
  });
});

describe("replay sanitising and the product sheet's tiers", () => {
  it("a replayed quantity offer claim is read, not dropped", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const out = sanitizeAppliedPromotions([{ promotionId: id, type: "quantity_tiers", lineAmounts: [20], nameEn: "Q" }], 1);
    expect(out).toHaveLength(1);
  });

  it("liveQuantityTiers lists the live tiers for a product, for the product sheet", () => {
    const q = tiers(["a"], [off(2, "10"), off(3, "15")]);
    expect(liveQuantityTiers([q, rule({})], "a", ctx)).toEqual([off(2, "10"), off(3, "15")]);
    expect(liveQuantityTiers([q], "b", ctx)).toEqual([]);
    expect(liveQuantityTiers([{ ...q, status: "paused" }], "a", ctx)).toEqual([]);
  });
});
