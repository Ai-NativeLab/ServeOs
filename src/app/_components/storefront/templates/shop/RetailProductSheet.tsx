"use client";
import { useState } from "react";
import { LowStockBadge, OfferCountdown } from "../../UrgencyBadges";
import type { QuantityTier } from "@/lib/promotion-rules";
import { QuantityTierPicker } from "../../QuantityTierPicker";
import { BundleContents } from "../../BundleContents";
import { CrossSellStrip } from "../../CrossSellStrip";
import { productText } from "../../bilingual";
import { useI18n } from "@/lib/i18n/client";
import type { MessageKey } from "@/lib/i18n";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import type { MenuProduct } from "@/app/_components/storefront/ProductCard";
import type { CartLine } from "@/app/_components/cart";
import { computeDimensionalQuantity } from "@/server/catalog/dimensional-pricing";
import { isDimensionalUom, requiredDimensions, type DimensionField } from "@/server/catalog/uom-values";

const DIMENSION_LABEL: Record<DimensionField, MessageKey> = {
  lengthMm: "shop.length", widthMm: "shop.width", thicknessMm: "shop.thickness",
};

export function RetailProductSheet({
  product, open, onOpenChange, onAdd, currency, tiers = [], suggestions = [], onAddSuggestion, onOpenSuggestion, lowStock, offerEndsAt,
}: {
  product: MenuProduct | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: (product: MenuProduct, variantId: string | null, quantity: number, dimensions?: CartLine["dimensions"]) => void;
  /** Live quantity-offer tiers for this product (conversion spec §2). */
  tiers?: QuantityTier[];
  /** Cross-sell (conversion spec §4): sellable suggestions, possibly none. */
  suggestions?: MenuProduct[];
  onAddSuggestion?: (p: MenuProduct) => void;
  onOpenSuggestion?: (p: MenuProduct) => void;
  /** Honest urgency (conversion spec §6): real stock left, a real offer end. */
  lowStock?: number | null;
  offerEndsAt?: string;
  currency: string;
}) {
  const { t, money, text: pick, locale } = useI18n();
  const [variantId, setVariantId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState(1);
  // P4: cut-list dimension inputs, keyed by field so unfilled ones stay
  // undefined rather than a stray "0" that would price a zero-size cut.
  const [dims, setDims] = useState<Record<DimensionField, string>>({ lengthMm: "", widthMm: "", thicknessMm: "" });
  // Reset the picker each time a (possibly re-opened) product becomes active.
  // Adjusted during render rather than in a useEffect, per
  // https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes.
  const [resetKey, setResetKey] = useState<string | null>(null);
  if (product && product.id !== resetKey) {
    setResetKey(product.id);
    setVariantId(product.variants.find((v) => v.inStock)?.id ?? null);
    setQuantity(1);
    setDims({ lengthMm: "", widthMm: "", thicknessMm: "" });
  } else if (!product && resetKey !== null) {
    setResetKey(null);
  }

  if (!product) return null;

  const selected = product.variants.find((v) => v.id === variantId) ?? null;
  const needsVariant = product.variants.length > 0;

  // P4: a dimensional product is priced from customer-entered measurements,
  // never a fixed each-price or a variant. Narrowed once here so every use
  // below has DimensionalUom, not the full UnitOfMeasure superset.
  const dimensionalUom = product.unitOfMeasure && isDimensionalUom(product.unitOfMeasure) ? product.unitOfMeasure : null;
  const isDimensional = dimensionalUom !== null;
  const fields = dimensionalUom ? requiredDimensions(dimensionalUom) : [];
  const parsedDims = Object.fromEntries(
    fields.map((f) => [f, dims[f].trim() === "" ? undefined : Number(dims[f])]),
  ) as Record<DimensionField, number | undefined>;
  const dimsComplete = fields.every((f) => parsedDims[f] !== undefined && parsedDims[f]! > 0);

  let dimensionalUnitPrice: number | null = null;
  if (dimensionalUom && dimsComplete) {
    try {
      dimensionalUnitPrice = product.effectivePrice * computeDimensionalQuantity(dimensionalUom, parsedDims);
    } catch {
      dimensionalUnitPrice = null; // shouldn't happen once dimsComplete, but never show a bad number
    }
  }

  const unitPrice = isDimensional ? (dimensionalUnitPrice ?? 0) : selected ? selected.price : product.effectivePrice;
  const canAdd = isDimensional ? dimsComplete : !needsVariant || selected !== null;
  const text = productText(locale, product);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex flex-col gap-0" closeLabel={t("common.close")}>
        {/* mt-4 clears the sheet's absolutely-positioned close button — see the
            fuller note in ProductSheet. */}
        {product.imageUrl && (
          <div className="relative mt-4 mb-4 aspect-[16/10] w-full flex-none">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={product.imageUrl} alt={text.name} loading="lazy" width={800} height={500} className="sf-img h-full w-full" />
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SheetHeader>
            {product.brand && <span className="eyebrow text-muted-foreground">{product.brand}</span>}
            <SheetTitle className="text-xl sm:text-2xl">{text.name}</SheetTitle>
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

          {isDimensional && (
            <div className="mt-5">
              <span className="eyebrow text-ink">{t("shop.cutSize")}</span>
              <p className="mt-1 text-xs text-muted-foreground">
                {t("shop.pricedPer", { price: money(product.effectivePrice, currency), unit: product.unitOfMeasure ?? "" })}
              </p>
              <div className="mt-2 grid grid-cols-3 gap-2">
                {fields.map((f) => (
                  <label key={f} className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">{t("shop.dimensionMm", { label: t(DIMENSION_LABEL[f]) })}</span>
                    <input
                      type="number" min={1} inputMode="numeric" value={dims[f]}
                      onChange={(e) => setDims((d) => ({ ...d, [f]: e.target.value }))}
                      className="rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-ink outline-none focus:border-primary-ink/60"
                    />
                  </label>
                ))}
              </div>
              {dimsComplete && dimensionalUnitPrice !== null && (
                <p className="mt-2 text-sm font-medium text-ink">
                  {t("shop.perPiece", { price: money(dimensionalUnitPrice, currency) })}
                </p>
              )}
            </div>
          )}

          {needsVariant && (
            <div className="mt-5">
              <span className="eyebrow text-ink">{t("shop.options")}</span>
              <div className="mt-2 flex flex-col gap-2">
                {product.variants.map((v) => {
                  const isSelected = variantId === v.id;
                  return (
                    <label
                      key={v.id}
                      className={`flex items-center justify-between rounded-xl border px-3.5 py-3 text-sm transition-colors ${
                        !v.inStock ? "cursor-not-allowed opacity-50" : "cursor-pointer"
                      } ${isSelected ? "border-primary-ink bg-accent/60" : "border-border bg-card hover:border-primary-ink/40"}`}
                    >
                      <span className="flex items-center gap-2.5">
                        <input
                          type="radio"
                          name={`${product.id}-variant`}
                          checked={isSelected}
                          disabled={!v.inStock}
                          onChange={() => setVariantId(v.id)}
                          className="accent-primary"
                        />
                        <span className={isSelected ? "font-medium text-ink" : "text-ink"}>{pick(v.nameEn, v.nameAr)}</span>
                      </span>
                      <span className={isSelected ? "font-medium text-primary-ink" : "text-muted-foreground"}>
                        {v.inStock ? money(v.price, currency) : t("common.outOfStock")}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <LowStockBadge count={lowStock} />
          <OfferCountdown endsAt={offerEndsAt} />
          <BundleContents bundle={product.bundle} />
          {!isDimensional && (
            <QuantityTierPicker tiers={tiers} unitPrice={unitPrice} quantity={quantity} onChoose={setQuantity} currency={currency} />
          )}
          <CrossSellStrip
            title="crossSell.goesWellWith" products={suggestions} currency={currency}
            onAdd={(p) => onAddSuggestion?.(p)} onOpen={(p) => onOpenSuggestion?.(p)}
          />
        </div>

        <div className="-mx-6 -mb-6 mt-5 flex flex-none items-center gap-3 border-t border-border bg-card px-6 pt-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <div className="inline-flex items-center gap-1 rounded-full border border-border px-1">
            {/* size-11 (44px) hit area — was a bare glyph with no padding, well under the 44px tap-target minimum */}
            <button type="button" onClick={() => setQuantity((q) => Math.max(1, q - 1))} className="grid size-11 place-items-center rounded-full text-lg leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("common.decreaseQuantity")}>−</button>
            <span className="w-4 text-center font-display font-semibold text-ink">{quantity}</span>
            <button type="button" onClick={() => setQuantity((q) => q + 1)} className="grid size-11 place-items-center rounded-full text-lg leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("common.increaseQuantity")}>+</button>
          </div>
          <Button
            disabled={!canAdd}
            onClick={() => {
              onAdd(product, variantId, quantity, isDimensional ? (parsedDims as CartLine["dimensions"]) : undefined);
              onOpenChange(false);
            }}
            className="flex-1 rounded-full"
          >
            {t("product.add", { price: money(unitPrice * quantity, currency) })}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
