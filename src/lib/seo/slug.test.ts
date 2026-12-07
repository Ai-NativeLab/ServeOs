import { describe, it, expect } from "vitest";
import { slugify, transliterateArabic, baseSlug, uniqueSlug, isValidSlug, SLUG_MAX } from "./slug";

describe("slugify", () => {
  it("lower-cases, hyphenates and trims", () => {
    expect(slugify("  Margherita Pizza (Large)!  ")).toBe("margherita-pizza-large");
    expect(slugify("Fish & Chips")).toBe("fish-and-chips");
    expect(slugify("Crème Brûlée")).toBe("creme-brulee");
  });

  it("transliterates Arabic", () => {
    expect(transliterateArabic("شاورما")).toBe("shawrma");
    expect(slugify("كشري مصري")).toBe("kshry-msry");
    expect(slugify("فول بالزيت الحار")).toBe("fwl-balzyt-alhar");
    expect(slugify("عصير ١٠٠٪")).toBe("syr-100");
  });

  it("ignores diacritics and tatweel", () => {
    expect(slugify("كُشَرِي")).toBe(slugify("كشري"));
    expect(slugify("كـــشري")).toBe(slugify("كشري"));
  });

  it("never exceeds the maximum and never ends in a hyphen", () => {
    const s = slugify("word ".repeat(60));
    expect(s.length).toBeLessThanOrEqual(SLUG_MAX);
    expect(s.endsWith("-")).toBe(false);
    expect(isValidSlug(s)).toBe(true);
  });

  it("returns empty for text with nothing usable", () => {
    expect(slugify("!!! ???")).toBe("");
  });
});

describe("baseSlug", () => {
  const id = "6f1c2e0a-3b4d-4c5e-8f90-123456789abc";
  it("prefers the English name", () => {
    expect(baseSlug("Koshary", "كشري", id)).toBe("koshary");
  });
  it("falls back to the Arabic name when the English one has no Latin letters", () => {
    expect(baseSlug("كشري", "كشري", id)).toBe("kshry");
  });
  it("falls back to the id when neither name gives anything", () => {
    expect(baseSlug("???", "؟؟؟", id)).toBe("item-6f1c2e0a");
  });
});

describe("uniqueSlug", () => {
  it("suffixes until free, keeping within the maximum", () => {
    expect(uniqueSlug("pizza", new Set())).toBe("pizza");
    expect(uniqueSlug("pizza", new Set(["pizza", "pizza-2"]))).toBe("pizza-3");
    const long = "a".repeat(SLUG_MAX);
    const next = uniqueSlug(long, new Set([long]));
    expect(next.length).toBeLessThanOrEqual(SLUG_MAX);
    expect(next.endsWith("-2")).toBe(true);
  });
});

describe("isValidSlug", () => {
  it("accepts only the slug form", () => {
    expect(isValidSlug("koshary-2")).toBe(true);
    for (const bad of ["", "Koshary", "-a", "a-", "a--b", "a b", "a/b", "../x", "a".repeat(SLUG_MAX + 1)]) {
      expect(isValidSlug(bad)).toBe(false);
    }
  });
});
