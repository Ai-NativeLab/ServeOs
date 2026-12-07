import { describe, it, expect } from "vitest";
import { computeOrderTotals, computeCheckoutTotals, computePaymentAdjustment, type CheckoutPricing } from "./order-totals";

const exclusive: CheckoutPricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 10 };
const inclusive: CheckoutPricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: true, serviceChargeRate: 0 };

describe("computePaymentAdjustment (#232)", () => {
  it("takes a percentage or a fixed amount of the goods subtotal after discounts", () => {
    expect(computePaymentAdjustment({ kind: "discount", valueType: "percent", value: 5 }, 200)).toEqual({ discount: 10, fee: 0 });
    expect(computePaymentAdjustment({ kind: "fee", valueType: "fixed", value: 15 }, 200)).toEqual({ discount: 0, fee: 15 });
    expect(computePaymentAdjustment({ kind: "fee", valueType: "percent", value: 2 }, 123.45)).toEqual({ discount: 0, fee: 2.47 });
  });

  it("never discounts below zero, and no rule is no adjustment", () => {
    expect(computePaymentAdjustment({ kind: "discount", valueType: "fixed", value: 500 }, 200)).toEqual({ discount: 200, fee: 0 });
    expect(computePaymentAdjustment(null, 200)).toEqual({ discount: 0, fee: 0 });
  });
});

describe("computeCheckoutTotals (#232)", () => {
  it("without a rule is exactly computeOrderTotals", () => {
    expect(computeCheckoutTotals(exclusive, 200, 25, null)).toEqual({ ...computeOrderTotals(exclusive, 200, 25), paymentMethodDiscount: 0, paymentMethodFee: 0 });
  });

  it("applies a method discount BEFORE service charge and VAT, leaving delivery alone", () => {
    const t = computeCheckoutTotals(exclusive, 200, 25, { kind: "discount", valueType: "percent", value: 10 });
    // 200 - 20 = 180; service 18 → taxable 198; VAT 27.72; + delivery 25
    expect(t).toMatchObject({ subtotal: 180, serviceChargeAmount: 18, vatAmount: 27.72, deliveryFee: 25, paymentMethodDiscount: 20, paymentMethodFee: 0, total: 250.72 });
  });

  it("adds a method fee AFTER VAT, beside the delivery fee, outside the VAT base", () => {
    const t = computeCheckoutTotals(exclusive, 200, 25, { kind: "fee", valueType: "fixed", value: 10 });
    const plain = computeOrderTotals(exclusive, 200, 25);
    expect(t).toMatchObject({ subtotal: 200, vatAmount: plain.vatAmount, paymentMethodFee: 10, total: plain.total + 10 });
  });

  it("works with VAT-inclusive prices too", () => {
    const t = computeCheckoutTotals(inclusive, 114, 0, { kind: "discount", valueType: "fixed", value: 14 });
    expect(t).toMatchObject({ subtotal: 100, vatAmount: 12.28, total: 100, paymentMethodDiscount: 14 });
  });
});
