import { describe, it, expect } from "vitest";
import { arabicDescription, categoryHeading, productText } from "./bilingual";

describe("arabicDescription", () => {
  it("returns the Arabic line when it is a real translation", () => {
    expect(arabicDescription("Charcoal-grilled.", "مشوية على الفحم.")).toBe("مشوية على الفحم.");
  });

  // The regression this exists for: the demo seed wrote descriptionAr = descEn,
  // so every seeded product rendered the identical English sentence twice.
  it("returns null when the Arabic column is just a copy of the English", () => {
    const en = "Charcoal-grilled, lemon-garlic marinade.";
    expect(arabicDescription(en, en)).toBeNull();
  });

  it("ignores whitespace when comparing — a trailing space is not a translation", () => {
    expect(arabicDescription("Grilled.", "  Grilled. ")).toBeNull();
  });

  it("returns null for missing, empty or whitespace-only Arabic", () => {
    expect(arabicDescription("Grilled.", null)).toBeNull();
    expect(arabicDescription("Grilled.", undefined)).toBeNull();
    expect(arabicDescription("Grilled.", "")).toBeNull();
    expect(arabicDescription("Grilled.", "   ")).toBeNull();
  });

  it("still shows Arabic when there is no English to duplicate", () => {
    expect(arabicDescription(null, "مشوية على الفحم.")).toBe("مشوية على الفحم.");
    expect(arabicDescription("", "مشوية على الفحم.")).toBe("مشوية على الفحم.");
  });

  it("trims what it returns, so the markup never carries stray padding", () => {
    expect(arabicDescription("Grilled.", "  مشوية.  ")).toBe("مشوية.");
  });
});

describe("productText", () => {
  const p = { nameEn: "Margherita", nameAr: "مارجريتا", descriptionEn: "Tomato and basil.", descriptionAr: "طماطم وريحان." };

  it("leads with Arabic on an Arabic page and prints no English", () => {
    expect(productText("ar", p)).toEqual({
      name: "مارجريتا", secondaryName: null, description: "طماطم وريحان.", secondaryDescription: null,
    });
  });

  it("falls back to English on an Arabic page when the Arabic field is empty", () => {
    const t = productText("ar", { ...p, nameAr: "  ", descriptionAr: null });
    expect(t.name).toBe("Margherita");
    expect(t.description).toBe("Tomato and basil.");
  });

  it("keeps the bilingual treatment on an English page", () => {
    expect(productText("en", p)).toEqual({
      name: "Margherita", secondaryName: "مارجريتا", description: "Tomato and basil.", secondaryDescription: "طماطم وريحان.",
    });
  });

  it("does not repeat an Arabic description that is a copy of the English", () => {
    expect(productText("en", { ...p, descriptionAr: p.descriptionEn }).secondaryDescription).toBeNull();
  });

  it("has no description when neither language has one", () => {
    expect(productText("ar", { nameEn: "Cola", nameAr: "كولا" }).description).toBeNull();
    expect(productText("en", { nameEn: "Cola", nameAr: "كولا" }).description).toBeNull();
  });
});

describe("categoryHeading", () => {
  it("shows only the Arabic name on an Arabic page", () => {
    expect(categoryHeading("ar", { nameEn: "Pizza", nameAr: "بيتزا" })).toEqual({ title: "بيتزا" });
  });

  it("falls back to the English name when there is no Arabic one", () => {
    expect(categoryHeading("ar", { nameEn: "Pizza", nameAr: "" })).toEqual({ title: "Pizza" });
  });

  it("keeps the Arabic eyebrow over the English title on an English page", () => {
    expect(categoryHeading("en", { nameEn: "Pizza", nameAr: "بيتزا" })).toEqual({ eyebrow: "بيتزا", title: "Pizza" });
  });
});
