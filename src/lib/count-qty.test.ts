import { describe, it, expect } from "vitest";
import { parseCountedQty, countVariance, formatVariance } from "./count-qty";

describe("parseCountedQty", () => {
  it("reads a typed decimal as a number", () => {
    expect(parseCountedQty("12.5")).toEqual({ ok: true, value: 12.5 });
    expect(parseCountedQty(" 7 ")).toEqual({ ok: true, value: 7 });
    expect(parseCountedQty("0")).toEqual({ ok: true, value: 0 });
    expect(parseCountedQty(".25")).toEqual({ ok: true, value: 0.25 });
  });

  it("treats an empty field as not counted, which is not the same as zero", () => {
    expect(parseCountedQty("")).toEqual({ ok: true, value: null });
    expect(parseCountedQty("   ")).toEqual({ ok: true, value: null });
  });

  it("rejects anything that is not a plain non-negative decimal", () => {
    for (const bad of ["abc", "-3", "1.2.3", "1e3", "12 kg", "0x10", "Infinity", "NaN", "+4", "1,5", "."]) {
      expect(parseCountedQty(bad), bad).toEqual({ ok: false });
    }
  });

  it("reads Arabic-Indic digits and the Arabic decimal separator, as an Egyptian keyboard types them", () => {
    expect(parseCountedQty("١٢٫٥")).toEqual({ ok: true, value: 12.5 });
    expect(parseCountedQty("٧")).toEqual({ ok: true, value: 7 });
  });
});

describe("countVariance", () => {
  it("is counted minus system, at the ledger's three decimals", () => {
    expect(countVariance(10, "7.5")).toBe(-2.5);
    expect(countVariance(4, "6")).toBe(2);
    expect(countVariance(0.3, "0.1")).toBe(-0.2); // not -0.19999999999999998
  });

  it("has no value while the field is empty or unreadable", () => {
    expect(countVariance(10, "")).toBeNull();
    expect(countVariance(10, "abc")).toBeNull();
  });
});

describe("formatVariance", () => {
  it("signs a surplus and a shortage so the direction is never a guess", () => {
    expect(formatVariance(2)).toBe("+2");
    expect(formatVariance(-2.5)).toBe("−2.5");
    expect(formatVariance(0)).toBe("0");
    expect(formatVariance(null)).toBe("—");
  });
});
