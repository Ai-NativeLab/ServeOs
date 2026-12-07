import { describe, it, expect } from "vitest";
import { toMinorUnits, fromMinorUnits } from "./minor-units";

describe("toMinorUnits", () => {
  it("converts a numeric string exactly, with no float rounding", () => {
    expect(toMinorUnits("0.00")).toBe(0);
    expect(toMinorUnits("1")).toBe(100);
    expect(toMinorUnits("1.5")).toBe(150);
    expect(toMinorUnits("120.05")).toBe(12005);
    // 0.29 * 100 is 28.999999999999996 in IEEE floats — the classic trap.
    expect(toMinorUnits("0.29")).toBe(29);
    expect(toMinorUnits("1234567.89")).toBe(123456789);
  });

  it("refuses anything that is not a non-negative amount with at most 2 decimals", () => {
    for (const bad of ["", "abc", "-1.00", "1.234", "1e3", " 1.00", "NaN", "Infinity", "1,000.00", ".5"]) {
      expect(() => toMinorUnits(bad), bad).toThrow();
    }
  });
});

describe("fromMinorUnits", () => {
  it("formats integer minor units as a 2-dp numeric string", () => {
    expect(fromMinorUnits(0)).toBe("0.00");
    expect(fromMinorUnits(5)).toBe("0.05");
    expect(fromMinorUnits(12005)).toBe("120.05");
    expect(fromMinorUnits(123456789)).toBe("1234567.89");
  });

  it("refuses non-integers and negatives", () => {
    for (const bad of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => fromMinorUnits(bad), String(bad)).toThrow();
    }
  });

  it("round-trips", () => {
    for (const s of ["0.01", "9.99", "100.00", "73.10"]) expect(fromMinorUnits(toMinorUnits(s))).toBe(s);
  });
});
