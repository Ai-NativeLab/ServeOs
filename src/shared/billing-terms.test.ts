import { describe, it, expect } from "vitest";
import {
  BILLING_TERMS, OFFERED_TERMS, billingTerm, termTotal, monthlyEquivalent, toMinorUnits, fromMinorUnits, addTermMonths,
} from "./billing-terms";

describe("billing terms", () => {
  it("defines monthly, quarterly, half-yearly and annual terms, discounts in basis points", () => {
    expect(BILLING_TERMS.map((t) => [t.key, t.months, t.discountBps])).toEqual([
      ["monthly", 1, 0],
      ["quarterly", 3, 0],
      ["halfYearly", 6, 1000],
      ["annual", 12, 2000],
    ]);
  });

  it("offers buyers only the terms at or above the three-month minimum", () => {
    expect(OFFERED_TERMS.map((t) => t.key)).toEqual(["quarterly", "halfYearly", "annual"]);
  });

  it("rejects a term key that does not exist", () => {
    expect(() => billingTerm("weekly")).toThrow(/unknown billing term/i);
  });
});

describe("term arithmetic is integer arithmetic", () => {
  it("reads a decimal price into minor units without going through a float", () => {
    expect(toMinorUnits("499")).toBe(49900);
    expect(toMinorUnits("0.1")).toBe(10);
    expect(toMinorUnits("1099.99")).toBe(109999);
    expect(toMinorUnits(699)).toBe(69900);
    expect(toMinorUnits("19.999")).toBe(1999); // sub-minor digits are dropped, never rounded up
    expect(() => toMinorUnits("abc")).toThrow(/not a money amount/i);
  });

  it("writes minor units back as a two-decimal string", () => {
    expect(fromMinorUnits(49900)).toBe("499.00");
    expect(fromMinorUnits(5)).toBe("0.05");
    expect(fromMinorUnits(0)).toBe("0.00");
  });

  it("totals a term at its discount, rounded half-up to a whole currency unit", () => {
    expect(termTotal("499", 1, 0)).toBe(499);
    expect(termTotal("499", 3, 0)).toBe(1497);
    expect(termTotal("499", 6, 1000)).toBe(2695);   // 2694.6
    expect(termTotal("699", 6, 1000)).toBe(3775);   // 3774.6
    expect(termTotal("1099", 12, 2000)).toBe(10550); // 10550.4
    expect(termTotal("0", 12, 2000)).toBe(0);
  });

  it("is exact where a float would not be", () => {
    // 0.1 × 3 is 0.30000000000000004 in floating point; 33.35 × 6 × 0.9 = 180.09.
    expect(termTotal("0.1", 3, 0)).toBe(0);
    expect(termTotal("33.35", 6, 1000)).toBe(180);
    expect(termTotal("16.5", 1, 0)).toBe(17); // exactly half rounds up
  });

  it("reports the monthly equivalent of a term", () => {
    expect(monthlyEquivalent("499", 3, 0)).toBe(499);
    expect(monthlyEquivalent("499", 12, 2000)).toBe(399);
    expect(monthlyEquivalent("0", 12, 2000)).toBe(0);
  });
});

describe("addTermMonths", () => {
  it("extends a date by the term's calendar months", () => {
    expect(addTermMonths(new Date("2026-01-15T10:00:00Z"), 12).toISOString()).toBe("2027-01-15T10:00:00.000Z");
    expect(addTermMonths(new Date("2026-01-15T10:00:00Z"), 3).toISOString()).toBe("2026-04-15T10:00:00.000Z");
  });

  it("clamps to the month's last day instead of spilling into the next month", () => {
    expect(addTermMonths(new Date("2026-01-31T10:00:00Z"), 1).toISOString()).toBe("2026-02-28T10:00:00.000Z");
  });

  it("keeps the original day-of-month anchor, so a 31st stays month-end across renewals", () => {
    const start = new Date("2026-01-31T10:00:00Z");
    const feb = addTermMonths(start, 1);
    // Renewing from 28 February with the anchor of the 31st lands on 31 March, not 28 March.
    expect(addTermMonths(feb, 1, start.getUTCDate()).toISOString()).toBe("2026-03-31T10:00:00.000Z");
    expect(addTermMonths(feb, 2, start.getUTCDate()).toISOString()).toBe("2026-04-30T10:00:00.000Z");
  });
});
