import { describe, it, expect } from "vitest";
import { applyPriceChange } from "./order-totals";

describe("applyPriceChange (bulk regular-price edits)", () => {
  it("sets an absolute price, rounded to the minor unit", () => {
    expect(applyPriceChange("10", { mode: "set", value: 12.345 })).toBe(12.35);
    expect(applyPriceChange("10", { mode: "set", value: 7 })).toBe(7);
  });

  it("adjusts by a percentage up or down, half away from zero at 2 decimals", () => {
    expect(applyPriceChange("19.99", { mode: "percent", value: 10 })).toBe(21.99); // 21.989
    expect(applyPriceChange("10.50", { mode: "percent", value: 5 })).toBe(11.03); // 11.025 → up
    expect(applyPriceChange("100", { mode: "percent", value: -15 })).toBe(85);
    expect(applyPriceChange("0.10", { mode: "percent", value: 7.5 })).toBe(0.11); // 0.1075
    expect(applyPriceChange("1.15", { mode: "percent", value: 0 })).toBe(1.15); // no float drift
  });

  it("adjusts by an amount", () => {
    expect(applyPriceChange("10", { mode: "amount", value: 2.5 })).toBe(12.5);
    expect(applyPriceChange("10", { mode: "amount", value: -0.1 })).toBe(9.9);
    expect(applyPriceChange("0.3", { mode: "amount", value: -0.1 })).toBe(0.2); // not 0.19999…
  });

  it("returns the raw result even when it is not a sellable price — the caller rejects it", () => {
    expect(applyPriceChange("1", { mode: "amount", value: -5 })).toBe(-4);
    expect(applyPriceChange("1", { mode: "percent", value: -100 })).toBe(0);
  });

  it("refuses non-finite input", () => {
    expect(() => applyPriceChange("abc", { mode: "percent", value: 5 })).toThrow();
    expect(() => applyPriceChange("1", { mode: "set", value: Number.NaN })).toThrow();
  });
});
