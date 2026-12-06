import { describe, it, expect } from "vitest";
import {
  contrastRatio, readableForeground, resolveStorefrontAccent, accessibleInk, brandStyle,
  DEFAULT_PRIMARY_COLOR, STOREFRONT_BACKGROUND, INK_MIN_CONTRAST,
} from "./brand-color";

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
      accent: "#1E3A8A", foreground: "#ffffff", ink: "#1E3A8A", source: "merchant",
    });
    expect(resolveStorefrontAccent("#FDE047", vertical).foreground).toBe("#1a0f0a");
  });

  it("falls back to the vertical accent when the colour is unset", () => {
    expect(resolveStorefrontAccent(null, vertical)).toEqual({ accent: vertical, foreground: null, ink: vertical, source: "vertical" });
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

/**
 * The brand colour is also used as TEXT (section headings, links, prices) and
 * as the focus ring, both drawn on the page background. A white or pale brand
 * colour vanishes there, so those uses get a darkened shade of the same hue.
 */
describe("accessibleInk", () => {
  const readable = (c: string) => contrastRatio(c, STOREFRONT_BACKGROUND) >= INK_MIN_CONTRAST;

  it("keeps a colour that already reads on the page background", () => {
    expect(accessibleInk("#1E3A8A")).toBe("#1E3A8A");
    expect(accessibleInk("#000000")).toBe("#000000");
    expect(accessibleInk("#0F172A")).toBe("#0F172A");
  });

  it("darkens white until it reads", () => {
    const ink = accessibleInk("#ffffff");
    expect(readable("#ffffff")).toBe(false);
    expect(readable(ink)).toBe(true);
    expect(ink).toMatch(/^#[0-9a-f]{6}$/);
  });

  it("darkens a pale colour, keeping its hue", () => {
    const ink = accessibleInk("#FDE047"); // pale yellow
    expect(readable(ink)).toBe(true);
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(ink.slice(i, i + 2), 16));
    // Still a yellow: red and green stay close and well above blue.
    expect(Math.abs(r - g)).toBeLessThan(40);
    expect(Math.min(r, g)).toBeGreaterThan(b * 2);
  });

  it("darkens no further than it has to", () => {
    for (const c of ["#ffffff", "#FDE047", "#2DD4C4", "#F0522B", "#fbf7f2", "#FFC0CB"]) {
      const ink = accessibleInk(c);
      const ratio = contrastRatio(ink, STOREFRONT_BACKGROUND);
      expect(ratio, c).toBeGreaterThanOrEqual(INK_MIN_CONTRAST);
      expect(ratio, c).toBeLessThan(INK_MIN_CONTRAST + 0.6);
    }
  });

  it("makes every possible extreme readable", () => {
    for (const c of ["#ffffff", "#fffffe", "#fbf7f2", "#ffff00", "#00ffff", "#ff00ff", "#00ff00", "#ff0000", "#0000ff", "#808080", "#010101"]) {
      expect(readable(accessibleInk(c)), c).toBe(true);
    }
  });

  it("honours a different background and threshold", () => {
    expect(contrastRatio(accessibleInk("#cccccc", "#ffffff", 3), "#ffffff")).toBeGreaterThanOrEqual(3);
  });
});

describe("the merchant colour as it is applied", () => {
  const vertical = "#38D08C";

  it("keeps the raw colour for filled surfaces and uses the readable shade for text and rings", () => {
    const brand = resolveStorefrontAccent("#FDE047", vertical);
    expect(brand.accent).toBe("#FDE047");
    expect(brand.ink).not.toBe("#FDE047");
    expect(contrastRatio(brand.ink, STOREFRONT_BACKGROUND)).toBeGreaterThanOrEqual(INK_MIN_CONTRAST);
    expect(brandStyle(brand)).toEqual({
      "--primary": "#FDE047", "--primary-foreground": "#1a0f0a", "--primary-ink": brand.ink, "--ring": brand.ink,
    });
  });

  it("a white brand colour still yields visible text and a visible focus ring", () => {
    const style = brandStyle(resolveStorefrontAccent("#ffffff", vertical));
    expect(style["--primary"]).toBe("#ffffff");
    expect(contrastRatio(style["--primary-ink"], STOREFRONT_BACKGROUND)).toBeGreaterThanOrEqual(INK_MIN_CONTRAST);
    expect(contrastRatio(style["--ring"], STOREFRONT_BACKGROUND)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(style["--primary-foreground"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("changes nothing on the vertical fallback", () => {
    expect(brandStyle(resolveStorefrontAccent(DEFAULT_PRIMARY_COLOR, vertical))).toEqual({});
  });
});
