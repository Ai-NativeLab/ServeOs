import { describe, it, expect } from "vitest";
import {
  computeOrderTotals, computeOrderTotalsAsOlderTills, type CheckoutPricing, computeLineTotal, computeCartTotals,
} from "./order-totals";

const base: CheckoutPricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 0 };

describe("computeOrderTotals", () => {
  it("matches today's computation with default settings (exclusive VAT, no service charge)", () => {
    const t = computeOrderTotals(base, 200, 25);
    expect(t).toEqual({ subtotal: 200, serviceChargeAmount: 0, vatRate: 14, vatAmount: 28, vatIncludedInPrices: false, deliveryFee: 25, total: 253 });
  });

  it("applies service charge before VAT (restaurant)", () => {
    const t = computeOrderTotals({ ...base, serviceChargeRate: 12 }, 100, 0);
    expect(t.serviceChargeAmount).toBe(12);
    expect(t.vatAmount).toBe(15.68); // 14% of 112
    expect(t.total).toBe(127.68);
  });

  it("inclusive VAT extracts an informational amount without changing the total", () => {
    const t = computeOrderTotals({ ...base, pricesIncludeVat: true }, 114, 10);
    expect(t.vatAmount).toBe(14); // 114 * 14/114
    expect(t.vatIncludedInPrices).toBe(true);
    expect(t.total).toBe(124); // subtotal + fee, VAT already inside
  });

  it("vatEnabled=false charges no VAT", () => {
    const t = computeOrderTotals({ ...base, vatEnabled: false }, 100, 0);
    expect(t.vatAmount).toBe(0);
    expect(t.vatRate).toBe(0);
    expect(t.total).toBe(100);
  });

  it("rounds each line to 2dp and lines sum to total", () => {
    const t = computeOrderTotals(base, 33.335, 0);
    expect(t.subtotal + t.serviceChargeAmount + t.vatAmount).toBeCloseTo(t.total, 10);
  });
});

const pricing = { vatEnabled: true, vatRate: 14, pricesIncludeVat: false, serviceChargeRate: 10 };

describe("computeLineTotal", () => {
  it("subtracts the line discount", () => {
    expect(computeLineTotal({ unitPrice: 100, quantity: 2, discountAmount: 50 })).toBe(150);
  });

  it("treats a missing discount as zero", () => {
    expect(computeLineTotal({ unitPrice: 100, quantity: 2 })).toBe(200);
  });

  it("never returns a negative line", () => {
    expect(computeLineTotal({ unitPrice: 100, quantity: 1, discountAmount: 500 })).toBe(0);
  });
});

describe("computeCartTotals", () => {
  it("applies discounts before service charge and VAT", () => {
    // subtotal 200 - 50 line - 50 order = 100
    // service charge 10% = 10 -> taxable 110 -> VAT 14% = 15.4 -> total 125.4
    const t = computeCartTotals(
      pricing,
      [{ unitPrice: 100, quantity: 2, discountAmount: 50 }],
      50,
    );
    expect(t.subtotal).toBe(100);
    expect(t.discountAmount).toBe(100);
    expect(t.serviceChargeAmount).toBe(10);
    expect(t.vatAmount).toBe(15.4);
    expect(t.total).toBe(125.4);
  });

  it("matches computeOrderTotals exactly when there are no discounts", () => {
    const lines = [{ unitPrice: 100, quantity: 2 }];
    const cart = computeCartTotals(pricing, lines, 0);
    const order = computeOrderTotals(pricing, 200, 0);
    expect(cart.total).toBe(order.total);
    expect(cart.vatAmount).toBe(order.vatAmount);
    expect(cart.serviceChargeAmount).toBe(order.serviceChargeAmount);
  });

  it("clamps an order discount larger than the subtotal to zero, never negative", () => {
    const t = computeCartTotals(pricing, [{ unitPrice: 100, quantity: 1 }], 500);
    expect(t.subtotal).toBe(0);
    expect(t.total).toBe(0);
  });

  it("correctly accumulates multi-line cart with per-line and order discounts", () => {
    // Three items with differing prices, quantities, and per-line discounts.
    // Line 1: (50 * 2) - 10 = 90
    // Line 2: (75 * 1) - 15 = 60
    // Line 3: (30 * 3) - 0 = 90
    // Gross subtotal: 240
    // After order discount of 20: discounted subtotal = 220
    // Service charge (10% of 220): 22
    // Taxable base: 242
    // VAT (14% of 242): 33.88
    // Total: 242 + 33.88 = 275.88
    // Discount amount: (10 + 15 + 0) + 20 = 45
    const t = computeCartTotals(
      pricing,
      [
        { unitPrice: 50, quantity: 2, discountAmount: 10 },
        { unitPrice: 75, quantity: 1, discountAmount: 15 },
        { unitPrice: 30, quantity: 3, discountAmount: 0 },
      ],
      20,
    );
    expect(t.subtotal).toBe(220);
    expect(t.discountAmount).toBe(45);
    expect(t.total).toBe(275.88);
  });
});

/**
 * VAT is rounded HALF-UP ON DECIMALS (ZATCA XML Implementation Standard §10;
 * the same rule ETA's line equations assume). `Math.round(x * 100) / 100` on a
 * binary float is not that: 1.50 × 15% is exactly 0.225, which a double holds
 * as 0.22499999999999998 and rounds DOWN to 0.22.
 */
describe("VAT and service charge round half-up on decimals, not on binary floats", () => {
  const exclusive = (vatRate: number, serviceChargeRate = 0): CheckoutPricing =>
    ({ vatEnabled: true, vatRate, pricesIncludeVat: false, serviceChargeRate });
  const inclusive = (vatRate: number): CheckoutPricing =>
    ({ vatEnabled: true, vatRate, pricesIncludeVat: true, serviceChargeRate: 0 });

  it("rounds 15% of 1.50 to 0.23, where float arithmetic gives 0.22", () => {
    expect(computeOrderTotals(exclusive(15), 1.5, 0)).toMatchObject({ vatAmount: 0.23, total: 1.73 });
  });

  it("rounds a service charge the same way", () => {
    // 10% of 0.45 is exactly 0.045 -> 0.05 (a double holds 0.045000000000000005, so this one was already right);
    // 15% of 1.50 is the case a double gets wrong.
    expect(computeOrderTotals({ vatEnabled: false, vatRate: 0, pricesIncludeVat: false, serviceChargeRate: 15 }, 1.5, 0))
      .toMatchObject({ serviceChargeAmount: 0.23, total: 1.73 });
  });

  /** The implementation this replaced, kept verbatim as the reference. */
  const legacyRound2 = (n: number) => Math.round(n * 100) / 100;
  const legacyVat = (pricing: CheckoutPricing, taxable: number) => pricing.pricesIncludeVat
    ? legacyRound2(taxable * (pricing.vatRate / (100 + pricing.vatRate)))
    : legacyRound2(taxable * (pricing.vatRate / 100));

  /** Exact arithmetic: is `cents × rate / base` (in cents) exactly half-way between two cents? */
  function exactHalfUp(cents: number, rate: number, base: number): { cents: number; tie: boolean } {
    const numerator = BigInt(cents) * BigInt(rate);
    const denominator = BigInt(base);
    const doubled = BigInt(2) * numerator;
    return {
      cents: Number((doubled + denominator) / (BigInt(2) * denominator)),
      tie: doubled % (BigInt(2) * denominator) === denominator,
    };
  }

  it.each([
    ["14% on top", exclusive(14), 14, 100],
    ["15% on top", exclusive(15), 15, 100],
    ["5% on top", exclusive(5), 5, 100],
    ["14% included", inclusive(14), 14, 114],
    ["15% included", inclusive(15), 15, 115],
  ] as const)("differs from the old arithmetic only on exact half-cent ties, and only upward (%s)", (_label, pricing, rate, base) => {
    let changed = 0;
    for (let cents = 0; cents <= 300_000; cents++) {
      const taxable = cents / 100;
      const now = computeOrderTotals(pricing, taxable, 0).vatAmount;
      const exact = exactHalfUp(cents, rate, base);
      // Always the exact decimal answer…
      expect(Math.round(now * 100)).toBe(exact.cents);
      const before = legacyVat(pricing, taxable);
      if (now === before) continue;
      // …and where that is not what the old code produced, the true value was a
      // half-cent tie that the float had landed just under.
      changed++;
      expect(exact.tie).toBe(true);
      expect(Math.round((now - before) * 100)).toBe(1);
    }
    // Non-vacuity for the on-top rates, where ties exist (e.g. 1.50 at 15%).
    if (!pricing.pricesIncludeVat && rate !== 14) expect(changed).toBeGreaterThan(0);
  });

  it("leaves every non-tie total exactly as it was", () => {
    for (const subtotal of [0, 0.01, 1, 9.99, 100, 115, 199.95, 1234.56, 99999.99]) {
      for (const pricing of [exclusive(14), exclusive(15), exclusive(14, 12), inclusive(14), inclusive(15)]) {
        const now = computeOrderTotals(pricing, subtotal, 7.5);
        const service = legacyRound2(subtotal * (pricing.serviceChargeRate / 100));
        const taxable = legacyRound2(subtotal + service);
        const vat = legacyVat(pricing, taxable);
        expect(now).toMatchObject({
          serviceChargeAmount: service, vatAmount: vat,
          total: legacyRound2(taxable + (pricing.pricesIncludeVat ? 0 : vat) + 7.5),
        });
      }
    }
  });
});

describe("computeOrderTotalsAsOlderTills — the arithmetic tills built before the half-up fix still use offline", () => {
  const exclusive15: CheckoutPricing = { vatEnabled: true, vatRate: 15, pricesIncludeVat: false, serviceChargeRate: 0 };

  it("reproduces the old float rounding exactly: 15% of 1.50 is 0.22 there", () => {
    expect(computeOrderTotalsAsOlderTills(exclusive15, 1.5, 0)).toMatchObject({ vatAmount: 0.22, total: 1.72 });
    expect(computeOrderTotals(exclusive15, 1.5, 0)).toMatchObject({ vatAmount: 0.23, total: 1.73 });
  });

  it("never differs from the current arithmetic by more than one cent in any figure", () => {
    const pricing: CheckoutPricing = { vatEnabled: true, vatRate: 15, pricesIncludeVat: false, serviceChargeRate: 0 };
    for (let cents = 0; cents <= 100_000; cents++) {
      const now = computeOrderTotals(pricing, cents / 100, 0);
      const old = computeOrderTotalsAsOlderTills(pricing, cents / 100, 0);
      expect(Math.abs(Math.round((now.total - old.total) * 100))).toBeLessThanOrEqual(1);
    }
  });

  it("is two cents below the current total when a service-charge tie pushes the VAT over a tie as well", () => {
    // 15% VAT on top of a 10% service charge, subtotal 40.15: the charge is
    // 4.015 (old 4.01, now 4.02) and the VAT on 44.16 / 44.17 lands either side
    // of a cent. Rare — about 3% of the subtotals on which the two disagree at
    // these rates. `placeOrder` accepts it on replay too: one cent per rounding
    // step, and only when the till's total is exactly this arithmetic's.
    const pricing: CheckoutPricing = { vatEnabled: true, vatRate: 15, pricesIncludeVat: false, serviceChargeRate: 10 };
    expect(computeOrderTotalsAsOlderTills(pricing, 40.15, 0)).toMatchObject({ serviceChargeAmount: 4.01, vatAmount: 6.62, total: 50.78 });
    expect(computeOrderTotals(pricing, 40.15, 0)).toMatchObject({ serviceChargeAmount: 4.02, vatAmount: 6.63, total: 50.8 });
  });
});
