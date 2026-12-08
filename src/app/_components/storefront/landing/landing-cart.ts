import type { Cart } from "@/app/_components/cart";

export type LandingCartProduct = {
  id: string; nameEn: string; nameAr: string; effectivePrice: number; inStock: boolean;
  requiresPrescription: boolean; unitOfMeasure: unknown; modifierGroups: unknown[];
  variants: { id: string; nameEn: string; nameAr: string; price: number; inStock: boolean }[];
};

/**
 * Whether the landing page can sell this product in its one-line form. A
 * product with modifier options or priced by measurement needs the
 * storefront's product sheet, so its page links there instead (#239).
 */
export function inlineOrderable(p: LandingCartProduct): boolean {
  if (!p.inStock || p.modifierGroups.length > 0 || p.unitOfMeasure) return false;
  return p.variants.length === 0 || p.variants.some((v) => v.inStock);
}

/** The landing page's own cart: one line of its product. Prices are display-only; placeOrder re-prices. */
export function landingCart(p: LandingCartProduct, branchId: string, variantId: string | undefined, quantity: number): Cart {
  const v = variantId ? p.variants.find((x) => x.id === variantId) : undefined;
  return {
    branchId,
    lines: [{
      productId: p.id,
      ...(v ? { variantId: v.id, variantNameEn: v.nameEn, variantNameAr: v.nameAr } : {}),
      nameEn: p.nameEn, nameAr: p.nameAr, quantity,
      unitPrice: v?.price ?? p.effectivePrice,
      selectedOptionIds: [], modifierSummaryEn: "",
      requiresPrescription: p.requiresPrescription,
    }],
  };
}
