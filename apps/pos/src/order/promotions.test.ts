import { describe, it, expect } from "vitest";
import { cartTotals, tillTotals, type CartLine } from "./cart";
import type { PromotionRule } from "@shared/promotion-rules";

const pricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 0 };
const lines: CartLine[] = [
  { productId: "a", name: "A", quantity: 2, selectedOptionIds: [], unitPrice: 50 },
  { productId: "b", name: "B", quantity: 1, selectedOptionIds: [], unitPrice: 30, discountAmount: 5 },
];
const rule = (over: Partial<PromotionRule>): PromotionRule => ({
  id: "r1", nameEn: "R", nameAr: "", code: null, type: "percentage", value: "10", buyQuantity: null, getQuantity: null,
  productIds: null, getProductIds: null, branchIds: null, channels: ["pos"], minSubtotal: null, startsAt: null, endsAt: null,
  schedule: null, status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null, ...over,
});
const promo = { timeZone: "Africa/Cairo", couponCode: null, now: new Date("2026-12-07T10:00:00Z") };

describe("tillTotals (#225)", () => {
  it("with no cached rules is exactly the old cartTotals", () => {
    const t = tillTotals(pricing, lines, 3, { ...promo, rules: [] });
    const { promotions, ...rest } = t;
    expect(promotions).toBeNull();
    expect(rest).toEqual(cartTotals(pricing, lines, 3));
  });

  it("applies an automatic offer and a coupon from the cache, counting them in the discount", () => {
    const t = tillTotals(pricing, lines, 0, {
      ...promo, couponCode: "save5",
      rules: [rule({}), rule({ id: "r2", code: "SAVE5", type: "fixed", value: "5" })],
    });
    // 100 + 25 = 125 → 10% = 12.50 → coupon 5 → 107.50; +14% VAT.
    expect(t.promotions?.discountTotal).toBe(17.5);
    expect(t.subtotal).toBe(107.5);
    expect(t.discountAmount).toBe(22.5);
    expect(t.total).toBe(122.55);
  });

  it("does not apply an offer outside its channel", () => {
    const t = tillTotals(pricing, lines, 0, { ...promo, rules: [rule({ channels: ["web"] })] });
    expect(t.promotions?.discountTotal).toBe(0);
  });
});
