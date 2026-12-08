/**
 * The price a product page shows the shopper (S8 F3, G2). Pure and
 * client-safe: the product sheet, the page's structured data / `og:price` and
 * the catalog feeds all use it, so an ad's price, the rich result and the page
 * the ad lands on always agree.
 *
 * The storefront shows catalog prices: the product's own price, or the chosen
 * variant's (an absolute price, not a delta). VAT a store adds at checkout is
 * not on the page, so it is not in this price either.
 */
export type ShownVariantCandidate = { id: string; price: number; inStock: boolean };

/** The variant a product page has chosen: the requested one when it is one of
 *  the product's (active) variants, else the first in stock — what the sheet
 *  preselects — else none. */
export function shownVariant<V extends ShownVariantCandidate>(variants: readonly V[], requested?: string | null): V | null {
  if (requested) {
    const asked = variants.find((v) => v.id === requested);
    if (asked) return asked;
  }
  return variants.find((v) => v.inStock) ?? null;
}

/** The unit price the page shows: the chosen variant's, else the product's. */
export function shownPrice(basePrice: number, variant: Pick<ShownVariantCandidate, "price"> | null): number {
  return variant ? variant.price : basePrice;
}

/** The query parameter that opens a product page with a variant chosen. */
export const VARIANT_PARAM = "variant";
