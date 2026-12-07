/**
 * Display helpers for quantity offers on the product sheet (conversion spec
 * §2). Display only: the money is computed by the promotions engine in the
 * cart, checkout and `placeOrder` — these figures are what one unit costs at
 * each tier, before any other offer.
 */
import { liveQuantityTiers, type PromotionRule, type QuantityTier, type RuleContext } from "@/lib/promotion-rules";

export type TierChip = { minQuantity: number; percent: number | null; unitPrice: number; active: boolean };

export function tierChips(tiers: QuantityTier[], unitPrice: number, quantity: number): TierChip[] {
  const sorted = [...tiers].sort((a, b) => a.minQuantity - b.minQuantity);
  const reached = sorted.filter((t) => t.minQuantity <= quantity).pop();
  const cents = Math.round(unitPrice * 100);
  return sorted.map((t) => {
    const off = t.kind === "percent"
      ? Number((BigInt(cents) * BigInt(Math.round(Number(t.value) * 100)) + BigInt(5000)) / BigInt(10000))
      : Math.round(Number(t.value) * 100);
    return {
      minQuantity: t.minQuantity,
      percent: t.kind === "percent" ? Number(t.value) : null,
      unitPrice: Math.max(0, cents - off) / 100,
      active: t === reached,
    };
  });
}

/** The live tiers per product id, from the rules the page was served. */
export function quantityTiersByProduct(rules: PromotionRule[], ctx: RuleContext): Record<string, QuantityTier[]> {
  const out: Record<string, QuantityTier[]> = {};
  for (const id of new Set(rules.filter((r) => r.type === "quantity_tiers").flatMap((r) => r.productIds ?? []))) {
    const tiers = liveQuantityTiers(rules, id, ctx);
    if (tiers.length > 0) out[id] = tiers;
  }
  return out;
}
