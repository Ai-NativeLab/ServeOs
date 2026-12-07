import { describe, it, expect } from "vitest";
import { computeOrderTotals, computeLineTotal, computeCheckoutTotals } from "./order-totals";

describe("computeCheckoutTotals (promotions, #225)", () => {
  const pricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 10 };
  const ctx = { now: new Date("2026-12-07T10:00:00Z"), timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b", deliveryFee: 25 };

  it("with no rules, equals the existing computeOrderTotals path exactly", () => {
    const lines = [{ productId: "a", unitPrice: 19.99, quantity: 3 }, { productId: "b", unitPrice: 0.1, quantity: 7 }];
    const got = computeCheckoutTotals({ pricing, lines, rules: [], context: ctx, orderDiscountAmount: 3, tradeDiscountPercent: 5 });
    const subtotal = lines.reduce((s, l) => s + computeLineTotal(l), 0);
    const trade = Math.round(subtotal * 0.05 * 100) / 100;
    const expected = computeOrderTotals(pricing, subtotal - Math.min(3 + trade, subtotal), 25);
    const { subtotal: s1, serviceChargeAmount, vatAmount, deliveryFee, total } = got;
    expect({ subtotal: s1, serviceChargeAmount, vatAmount, deliveryFee, total }).toEqual({
      subtotal: expected.subtotal, serviceChargeAmount: expected.serviceChargeAmount, vatAmount: expected.vatAmount,
      deliveryFee: expected.deliveryFee, total: expected.total,
    });
  });

  it("takes promotions off the lines before the order discount, service charge and VAT", () => {
    const rule = {
      id: "r", nameEn: "R", nameAr: "", code: null, type: "percentage" as const, value: "10", buyQuantity: null, getQuantity: null,
      productIds: null, getProductIds: null, branchIds: null, channels: ["web" as const], minSubtotal: null, startsAt: null, endsAt: null,
      schedule: null, status: "active" as const, usageLimit: null, usageCount: 0, perCustomerLimit: null,
    };
    const got = computeCheckoutTotals({ pricing, lines: [{ productId: "a", unitPrice: 100, quantity: 2 }], rules: [rule], context: ctx, orderDiscountAmount: 10 });
    expect(got.lineTotals).toEqual([180]);
    expect(got.subtotal).toBe(170);
    expect(got.serviceChargeAmount).toBe(17);
    expect(got.vatAmount).toBe(26.18);
    expect(got.total).toBe(170 + 17 + 26.18 + 25);
  });
});
