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
  /** §6: real stock of tracked products at or below the store's threshold. */
  lowStock: Record<string, number>;
  /** §6: the real end time (ISO) of a live offer reaching the product, ≤ 72 h away. */
  offerEnds: Record<string, string>;
  /** §6: show the "recently ordered" popup (real completed orders only). */
  recentOrders: boolean;
};

export const NO_CONVERSION: StorefrontConversion = { quantityTiers: {}, crossSell: {}, lowStock: {}, offerEnds: {}, recentOrders: false };
