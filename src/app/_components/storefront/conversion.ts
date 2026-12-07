/**
 * What the storefront needs from the conversion tools (conversion spec), as
 * one prop threaded from the page to the menu. Empty = a store not using
 * them, which renders exactly what it always did.
 */
import type { QuantityTier } from "@/lib/promotion-rules";

export type StorefrontConversion = {
  /** Live quantity-offer tiers by product id (§2). */
  quantityTiers: Record<string, QuantityTier[]>;
  /** Suggested product ids per product (§4): merchant-chosen, else often bought together. */
  crossSell: Record<string, string[]>;
};

export const NO_CONVERSION: StorefrontConversion = { quantityTiers: {}, crossSell: {} };
