import { describe, it, expect } from "vitest";
import { TERMS, termTotal, monthlyEquivalent } from "./terms";

describe("TERMS", () => {
  it("offers three terms starting at a three-month minimum", () => {
    expect(TERMS.map((t) => t.months)).toEqual([3, 6, 12]);
  });

  // Basis points since issue #217: 1000 bps = a tenth, 2000 bps = a fifth.
  it("discounts nothing quarterly, a tenth half-yearly, a fifth annually", () => {
    expect(TERMS.map((t) => t.discountBps)).toEqual([0, 1000, 2000]);
  });
});

describe("termTotal", () => {
  it("charges list price for the quarterly term", () => {
    expect(termTotal(499, 3, 0)).toBe(1497);
    expect(termTotal(699, 3, 0)).toBe(2097);
    expect(termTotal(1099, 3, 0)).toBe(3297);
  });

  it("applies the half-yearly discount and rounds to whole pounds", () => {
    expect(termTotal(499, 6, 1000)).toBe(2695);
    expect(termTotal(699, 6, 1000)).toBe(3775);
    expect(termTotal(1099, 6, 1000)).toBe(5935);
  });

  it("applies the annual discount", () => {
    expect(termTotal(499, 12, 2000)).toBe(4790);
    expect(termTotal(699, 12, 2000)).toBe(6710);
    expect(termTotal(1099, 12, 2000)).toBe(10550);
  });

  it("keeps the free tier free on every term", () => {
    for (const t of TERMS) expect(termTotal(0, t.months, t.discountBps)).toBe(0);
  });
});

describe("monthlyEquivalent", () => {
  it("reports what the discounted term works out to per month", () => {
    expect(monthlyEquivalent(499, 3, 0)).toBe(499);
    expect(monthlyEquivalent(499, 12, 2000)).toBe(399);
  });

  it("does not divide by zero for the free tier", () => {
    expect(monthlyEquivalent(0, 12, 2000)).toBe(0);
  });
});
