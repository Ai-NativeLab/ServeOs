import { describe, it, expect } from "vitest";
import { landingCart, inlineOrderable } from "./landing-cart";

const mug = {
  id: "p1", nameEn: "Clay mug", nameAr: "كوب", effectivePrice: 150, inStock: true, requiresPrescription: false,
  unitOfMeasure: null, modifierGroups: [], variants: [] as { id: string; nameEn: string; nameAr: string; price: number; inStock: boolean }[],
};

describe("landing page cart", () => {
  it("is one line of this product for the chosen branch and quantity", () => {
    expect(landingCart(mug, "b1", undefined, 3)).toEqual({
      branchId: "b1",
      lines: [{ productId: "p1", nameEn: "Clay mug", nameAr: "كوب", quantity: 3, unitPrice: 150, selectedOptionIds: [], modifierSummaryEn: "", requiresPrescription: false }],
    });
  });

  it("carries the chosen variant and its price", () => {
    const withSizes = { ...mug, variants: [{ id: "v1", nameEn: "Large", nameAr: "كبير", price: 180, inStock: true }] };
    expect(landingCart(withSizes, "b1", "v1", 1).lines[0]).toMatchObject({ variantId: "v1", variantNameEn: "Large", variantNameAr: "كبير", unitPrice: 180 });
  });

  it("only products without options or measurements, in stock, are ordered inline", () => {
    expect(inlineOrderable(mug)).toBe(true);
    expect(inlineOrderable({ ...mug, inStock: false })).toBe(false);
    expect(inlineOrderable({ ...mug, modifierGroups: [{}] })).toBe(false);
    expect(inlineOrderable({ ...mug, unitOfMeasure: "m" })).toBe(false);
    expect(inlineOrderable({ ...mug, variants: [{ id: "v1", nameEn: "L", nameAr: "", price: 1, inStock: false }] })).toBe(false);
  });
});
