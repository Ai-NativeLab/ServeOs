"use client";
import { useEffect, useState } from "react";
import { LowStockBadge, OfferCountdown } from "./UrgencyBadges";
import { productText } from "./bilingual";
import { useI18n } from "@/lib/i18n/client";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import type { MenuProduct } from "./ProductCard";
import type { QuantityTier } from "@/lib/promotion-rules";
import { QuantityTierPicker } from "./QuantityTierPicker";
import { BundleContents } from "./BundleContents";
import { CrossSellStrip } from "./CrossSellStrip";

export function ProductSheet({
  product, open, onOpenChange, onAdd, currency, tiers = [], suggestions = [], onAddSuggestion, onOpenSuggestion, lowStock, offerEndsAt,
}: {
  product: MenuProduct | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (product: MenuProduct, optionIds: string[], quantity: number) => void;
  currency: string;
  /** Live quantity-offer tiers for this product (conversion spec §2). */
  tiers?: QuantityTier[];
  /** Cross-sell (conversion spec §4): sellable suggestions, possibly none. */
  suggestions?: MenuProduct[];
  onAddSuggestion?: (p: MenuProduct) => void;
  onOpenSuggestion?: (p: MenuProduct) => void;
  /** Honest urgency (conversion spec §6): real stock left, a real offer end. */
  lowStock?: number | null;
  offerEndsAt?: string;
}) {
  const { t, money, text: pick, locale } = useI18n();
  const [selected, setSelected] = useState<string[]>([]);
  const [quantity, setQuantity] = useState(1);

  useEffect(() => {
    if (product) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resetting selection/quantity when a new product opens
      setSelected(product.modifierGroups.flatMap((g) => g.options).filter((o) => o.isDefault).map((o) => o.id));
      setQuantity(1);
    }
  }, [product]);

  if (!product) return null;

  function toggle(gMax: number, groupOptionIds: string[], id: string) {
    setSelected((prev) => {
      const inGroup = prev.filter((x) => groupOptionIds.includes(x));
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (gMax === 1) return [...prev.filter((x) => !groupOptionIds.includes(x)), id];
      if (inGroup.length >= gMax) return prev;
      return [...prev, id];
    });
  }

  const deltas = product.modifierGroups
    .flatMap((g) => g.options)
    .filter((o) => selected.includes(o.id))
    .reduce((s, o) => s + Number(o.priceDelta), 0);
  const unitPrice = product.effectivePrice + deltas;
  const total = unitPrice * quantity;
  const text = productText(locale, product);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex flex-col gap-0" closeLabel={t("common.close")}>
        {/* mt-4 keeps the image clear of the sheet's close button, which is
            absolutely positioned at top-4 end-4. The sheet's p-6 leaves a
            24px gutter and the icon eats 16px of it, so without this the X's
            bottom-left corner sits ON the photo — overlapping it by 8px in
            both directions. */}
        {product.imageUrl && (
          <div className="relative mt-4 mb-4 aspect-[16/10] w-full flex-none">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={product.imageUrl}
              alt={text.name}
              loading="lazy"
              width={800}
              height={500}
              className="sf-img h-full w-full"
            />
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          <SheetHeader>
            <SheetTitle className="text-xl sm:text-2xl">{text.name}</SheetTitle>
            {/* The Arabic name comes along too. The grid card already shows both
                names, so a detail sheet that drops to English-only — and then
                carries an Arabic description under it — reads like a bug. */}
            {text.secondaryName && (
              <span dir="rtl" className="block text-sm text-muted-foreground">{text.secondaryName}</span>
            )}
            {text.description && <SheetDescription>{text.description}</SheetDescription>}
            {text.secondaryDescription && (
              <SheetDescription dir="rtl">
                {text.secondaryDescription}
              </SheetDescription>
            )}
          </SheetHeader>

          {product.modifierGroups.map((g) => {
            const ids = g.options.map((o) => o.id);
            return (
              <div key={g.id} className="mt-5">
                <div className="flex items-baseline justify-between">
                  <span className="eyebrow text-ink">{pick(g.nameEn, g.nameAr)}</span>
                  <span className="text-xs font-medium text-muted-foreground">
                    {g.required ? t("product.required") : t("product.optional")}
                  </span>
                </div>
                <div className="mt-2 flex flex-col gap-2">
                  {g.options.map((o) => {
                    const isSelected = selected.includes(o.id);
                    return (
                      <label
                        key={o.id}
                        className={`flex cursor-pointer items-center justify-between rounded-xl border px-3.5 py-2.5 text-sm transition-colors ${
                          isSelected
                            ? "border-primary-ink bg-accent/60"
                            : "border-border bg-card hover:border-primary-ink/40"
                        }`}
                      >
                        <span className="flex items-center gap-2.5">
                          <input
                            type={g.maxSelections === 1 ? "radio" : "checkbox"}
                            name={`${product.id}-${g.id}`}
                            checked={isSelected}
                            onChange={() => toggle(g.maxSelections, ids, o.id)}
                            className="accent-primary"
                          />
                          <span className={isSelected ? "font-medium text-ink" : "text-ink"}>{pick(o.nameEn, o.nameAr)}</span>
                        </span>
                        {Number(o.priceDelta) > 0 && (
                          <span className={isSelected ? "font-medium text-primary-ink" : "text-muted-foreground"}>
                            +{money(Number(o.priceDelta), currency)}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>
            );
          })}

          <LowStockBadge count={lowStock} />
          <OfferCountdown endsAt={offerEndsAt} />
          <BundleContents bundle={product.bundle} />
          <QuantityTierPicker tiers={tiers} unitPrice={unitPrice} quantity={quantity} onChoose={setQuantity} currency={currency} />
          <CrossSellStrip
            title="crossSell.goesWellWith" products={suggestions} currency={currency}
            onAdd={(p) => onAddSuggestion?.(p)} onOpen={(p) => onOpenSuggestion?.(p)}
          />
        </div>

        <div className="-mx-6 -mb-6 mt-5 flex flex-none items-center gap-3 border-t border-border bg-card px-6 pt-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <div className="inline-flex items-center gap-1 rounded-full border border-border px-1">
            {/* size-11 (44px) hit area — was a bare glyph with no padding, well under the 44px tap-target minimum */}
            <button type="button" onClick={() => setQuantity((q) => Math.max(1, q - 1))} className="grid size-11 place-items-center rounded-full text-lg leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("common.decreaseQuantity")}>
              −
            </button>
            <span className="w-4 text-center font-display font-semibold text-ink">{quantity}</span>
            <button type="button" onClick={() => setQuantity((q) => q + 1)} className="grid size-11 place-items-center rounded-full text-lg leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("common.increaseQuantity")}>
              +
            </button>
          </div>
          <Button
            disabled={!product.inStock}
            onClick={() => {
              if (!product.inStock) return;
              onAdd(product, selected, quantity);
              onOpenChange(false);
            }}
            className="flex-1 rounded-full"
          >
            {product.inStock ? t("product.add", { price: money(total, currency) }) : t("common.outOfStock")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
