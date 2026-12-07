"use client";
import { useI18n } from "@/lib/i18n/client";
import type { QuantityTier } from "@/lib/promotion-rules";
import { tierChips } from "./quantity-tiers";

/**
 * A quantity offer's tiers as selectable chips (conversion spec §2): picking
 * one sets the quantity. The price on each chip is one unit at that tier,
 * before any other offer; the cart shows the real discount.
 */
export function QuantityTierPicker({
  tiers, unitPrice, quantity, onChoose, currency,
}: {
  tiers: QuantityTier[];
  unitPrice: number;
  quantity: number;
  onChoose: (quantity: number) => void;
  currency: string;
}) {
  const { t, money } = useI18n();
  if (tiers.length === 0) return null;
  return (
    <div className="mt-5" data-testid="quantity-tiers">
      <span className="eyebrow text-ink">{t("product.tiersTitle")}</span>
      <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label={t("product.tiersTitle")}>
        {tierChips(tiers, unitPrice, quantity).map((c) => (
          <button
            key={c.minQuantity}
            type="button"
            aria-pressed={c.active}
            onClick={() => onChoose(c.minQuantity)}
            className={`rounded-xl border px-3 py-2 text-start text-sm transition-colors ${
              c.active ? "border-primary-ink bg-accent/60 font-medium text-ink" : "border-border bg-card text-ink hover:border-primary-ink/40"
            }`}
          >
            <span className="block">
              {c.percent !== null
                ? t("product.tierPercent", { count: c.minQuantity, percent: c.percent })
                : t("product.tierFrom", { count: c.minQuantity })}
            </span>
            <span className="block text-xs text-muted-foreground">{t("product.tierEach", { price: money(c.unitPrice, currency) })}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
