import { describe, it, expect } from "vitest";
import {
  BILLING_TERMS, OFFERED_TERMS, billingTerm, termAmount, monthlyNormalised, addTermMonths,
} from "./billing-terms";

describe("billing terms", () => {
  it("defines monthly, quarterly, half-yearly and annual terms", () => {
    expect(BILLING_TERMS.map((t) => [t.key, t.months, t.discount])).toEqual([
      ["monthly", 1, 0],
      ["quarterly", 3, 0],
      ["halfYearly", 6, 0.1],
      ["annual", 12, 0.2],
    ]);
  });

  it("offers buyers only the terms at or above the three-month minimum", () => {
    expect(OFFERED_TERMS.map((t) => t.key)).toEqual(["quarterly", "halfYearly", "annual"]);
  });

  it("rejects a term key that does not exist", () => {
    expect(() => billingTerm("weekly")).toThrow(/unknown billing term/i);
  });

  it("invoices the whole term as a money string, with the term's discount", () => {
    expect(termAmount("499", "monthly")).toBe("499.00");
    expect(termAmount("499", "quarterly")).toBe("1497.00");
    expect(termAmount("499", "halfYearly")).toBe("2695.00");
    expect(termAmount("1099", "annual")).toBe("10550.00");
  });

  it("normalises a term invoice back to one month", () => {
    expect(monthlyNormalised("10550.00", 12)).toBeCloseTo(879.17, 2);
    expect(monthlyNormalised("1497.00", 3)).toBe(499);
  });

  it("extends a date by the term's calendar months", () => {
    expect(addTermMonths(new Date("2026-01-15T10:00:00Z"), 12).toISOString()).toBe("2027-01-15T10:00:00.000Z");
    expect(addTermMonths(new Date("2026-01-15T10:00:00Z"), 3).toISOString()).toBe("2026-04-15T10:00:00.000Z");
  });
});
