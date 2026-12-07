import { describe, it, expect } from "vitest";
import { allocateBundleLine, effectiveBundlePrice } from "./bundles";

// Conversion spec §3.

describe("effectiveBundlePrice", () => {
  it("is the bundle price, never more than the parts", () => {
    expect(effectiveBundlePrice(150, [{ unitPrice: 100, quantity: 1 }, { unitPrice: 30, quantity: 2 }])).toBe(150);
    expect(effectiveBundlePrice(200, [{ unitPrice: 100, quantity: 1 }, { unitPrice: 30, quantity: 2 }])).toBe(160);
  });
});

describe("allocateBundleLine", () => {
  const parts = [{ unitPrice: 100, quantity: 1 }, { unitPrice: 60, quantity: 1 }, { unitPrice: 15, quantity: 2 }];

  it("splits the bundle discount across the components by gross, exactly", () => {
    // 2 bundles at 149.99: gross 380.00, charged 299.98 → 80.02 off.
    const r = allocateBundleLine(parts, 2, 149.99, 0);
    expect(r.gross).toEqual([200, 120, 60]);
    expect(r.bundleDiscount).toEqual([42.12, 25.27, 12.63]);
    expect(r.lineTotals).toEqual([157.88, 94.73, 47.37]);
    expect(r.lineTotals.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(299.98);
    expect(r.effectiveUnitPrice).toBe(149.99);
  });

  it("a manual line discount comes off on top, allocated over what is left", () => {
    const r = allocateBundleLine(parts, 1, 150, 15);
    expect(r.bundleDiscount.reduce((s, x) => s + x, 0)).toBeCloseTo(40, 10);
    expect(r.manualDiscount.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(15);
    expect(r.lineTotals.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(135);
  });

  it("parts cheaper than the bundle price: no discount, the shopper pays the parts", () => {
    const r = allocateBundleLine(parts, 1, 500, 0);
    expect(r.bundleDiscount).toEqual([0, 0, 0]);
    expect(r.effectiveUnitPrice).toBe(190);
  });

  it("till wins: a till price above the parts is booked whole, the components priced up to carry it", () => {
    // The till sold at 110; the parts now cost 50 + 2 × 10 = 70.
    const cheap = [{ unitPrice: 50, quantity: 1 }, { unitPrice: 10, quantity: 2 }];
    const r = allocateBundleLine(cheap, 3, 110, 0, { tillWins: true });
    expect(r.effectiveUnitPrice).toBe(110);
    expect(r.lineTotals.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(330);
    expect(r.bundleDiscount.every((d) => d >= 0)).toBe(true);
    // Each component reads unit × quantity − discount = net, in whole piastres.
    r.unitPrices.forEach((u, k) => {
      const q = cheap[k].quantity * 3;
      expect(Math.round(u * 100) * q - Math.round(r.bundleDiscount[k] * 100)).toBe(Math.round(r.lineTotals[k] * 100));
    });
  });

  it("till wins below the parts is the ordinary bundle discount", () => {
    const r = allocateBundleLine(parts, 1, 150, 0, { tillWins: true });
    expect(r.unitPrices).toEqual([100, 60, 15]);
    expect(r.bundleDiscount.reduce((s, x) => Math.round((s + x) * 100) / 100, 0)).toBe(40);
  });

  it("a manual discount never takes a component below zero", () => {
    const r = allocateBundleLine(parts, 1, 150, 1000);
    expect(r.lineTotals).toEqual([0, 0, 0]);
  });
});
