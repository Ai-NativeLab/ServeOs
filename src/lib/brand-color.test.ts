import { describe, it, expect } from "vitest";
import { contrastRatio, readableForeground, resolveStorefrontAccent, DEFAULT_PRIMARY_COLOR } from "./brand-color";

describe("contrastRatio", () => {
  it("is 21 between black and white and 1 for identical colours", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#336699", "#336699")).toBeCloseTo(1, 5);
  });
});

describe("readableForeground", () => {
  it("picks white on a dark brand colour", () => {
    expect(readableForeground("#1E3A8A")).toBe("#ffffff");
  });

  it("picks dark ink on a light brand colour", () => {
    expect(readableForeground("#FDE047")).toBe("#1a0f0a");
  });

  it("always returns the option with the higher contrast", () => {
    for (const bg of ["#E11D48", "#2DD4C4", "#888888", "#F0522B", "#0F172A", "#ffffff"]) {
      const fg = readableForeground(bg);
      const other = fg === "#ffffff" ? "#1a0f0a" : "#ffffff";
      expect(contrastRatio(bg, fg), bg).toBeGreaterThanOrEqual(contrastRatio(bg, other));
    }
  });
});

describe("resolveStorefrontAccent", () => {
  const vertical = "#38D08C";

  it("uses the merchant's colour with a contrast-checked foreground", () => {
    expect(resolveStorefrontAccent("#1E3A8A", vertical)).toEqual({
      accent: "#1E3A8A", foreground: "#ffffff", source: "merchant",
    });
    expect(resolveStorefrontAccent("#FDE047", vertical).foreground).toBe("#1a0f0a");
  });

  it("falls back to the vertical accent when the colour is unset", () => {
    expect(resolveStorefrontAccent(null, vertical)).toEqual({ accent: vertical, foreground: null, source: "vertical" });
    expect(resolveStorefrontAccent("", vertical).source).toBe("vertical");
  });

  it("falls back to the vertical accent when the colour is still the column default", () => {
    expect(resolveStorefrontAccent(DEFAULT_PRIMARY_COLOR, vertical).accent).toBe(vertical);
    expect(resolveStorefrontAccent(DEFAULT_PRIMARY_COLOR.toLowerCase(), vertical).accent).toBe(vertical);
  });

  it("never lets a malformed value reach the stylesheet", () => {
    expect(resolveStorefrontAccent("red; background:url(x)", vertical).accent).toBe(vertical);
    expect(resolveStorefrontAccent("#12345", vertical).accent).toBe(vertical);
  });

  it("expands shorthand hex", () => {
    expect(resolveStorefrontAccent("#0af", vertical).accent).toBe("#00aaff");
  });
});
