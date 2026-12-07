import { describe, it, expect } from "vitest";
import { tillTotals, type CartLine } from "./cart";
import type { PromotionRule } from "@shared/promotion-rules";

// Conversion spec §2: the till applies quantity offers from its cached rules
// with the same evaluator the server replays with.

const pricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 0 };
const rule = (over: Partial<PromotionRule>): PromotionRule => ({
  id: "r1", nameEn: "R", nameAr: "", code: null, type: "percentage", value: "10", buyQuantity: null, getQuantity: null,
  productIds: null, getProductIds: null, branchIds: null, channels: ["pos"], minSubtotal: null, startsAt: null, endsAt: null,
  schedule: null, status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null, ...over,
});
const promo = { timeZone: "Africa/Cairo", couponCode: null, now: new Date("2026-12-07T10:00:00Z") };

describe("quantity offers at the till", () => {
  const offer = rule({
    type: "quantity_tiers", value: null, productIds: ["a"],
    tiers: [{ minQuantity: 2, kind: "amount_off", value: "5" }, { minQuantity: 3, kind: "amount_off", value: "10" }],
  });

  it("takes the reached tier off every unit of the product", () => {
    const lines: CartLine[] = [{ productId: "a", name: "A", quantity: 3, selectedOptionIds: [], unitPrice: 100 }];
    const t = tillTotals(pricing, lines, 0, { ...promo, rules: [offer] });
    expect(t.promotions?.applied.map((a) => [a.type, a.lineDiscount])).toEqual([["quantity_tiers", 30]]);
    expect(t.subtotal).toBe(270);
    expect(t.total).toBe(307.8);
  });

  it("one unit short of the first tier changes nothing", () => {
    const lines: CartLine[] = [{ productId: "a", name: "A", quantity: 1, selectedOptionIds: [], unitPrice: 100 }];
    expect(tillTotals(pricing, lines, 0, { ...promo, rules: [offer] }).promotions?.discountTotal).toBe(0);
  });
});

describe("bundles at the till (conversion spec §1, §3)", () => {
  it("a whole-cart offer reaches a bundle line; a scoped offer naming it does not", () => {
    const lines: CartLine[] = [
      { productId: "meal", name: "Meal", quantity: 1, selectedOptionIds: [], unitPrice: 110, bundled: true },
      { productId: "a", name: "A", quantity: 1, selectedOptionIds: [], unitPrice: 50 },
    ];
    const whole = tillTotals(pricing, lines, 0, { ...promo, rules: [rule({ value: "10" })] });
    expect(whole.promotions?.lineDiscounts).toEqual([11, 5]);
    const scoped = tillTotals(pricing, lines, 0, { ...promo, rules: [rule({ value: "10", productIds: ["meal", "a"] })] });
    expect(scoped.promotions?.lineDiscounts).toEqual([0, 5]);
  });
});
