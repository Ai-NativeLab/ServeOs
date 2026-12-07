"use client";
import { useI18n } from "@/lib/i18n/client";
import type { MessageKey } from "@/lib/i18n";
import type { MenuProduct } from "./ProductCard";
import { productText } from "./bilingual";

/** A product the shopper can add in one tap: no choices to make. */
export function isQuickAddable(p: MenuProduct): boolean {
  return p.inStock && p.variants.length === 0 && !p.unitOfMeasure && !p.modifierGroups.some((g) => g.required);
}

/**
 * Cross-sell suggestions (conversion spec §4): the merchant's related
 * products, or what is often bought together in this store's completed
 * orders. Renders nothing when there is nothing real to suggest.
 */
export function CrossSellStrip({
  title, products, onAdd, onOpen, currency,
}: {
  title: MessageKey;
  products: MenuProduct[];
  onAdd: (p: MenuProduct) => void;
  onOpen: (p: MenuProduct) => void;
  currency: string;
}) {
  const { t, money, locale } = useI18n();
  if (products.length === 0) return null;
  return (
    <div className="mt-5" data-testid="cross-sell">
      <span className="eyebrow text-ink">{t(title)}</span>
      <ul className="mt-2 flex flex-col gap-2">
        {products.map((p) => {
          const name = productText(locale, p).name;
          const quick = isQuickAddable(p);
          return (
            <li key={p.id} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-2 text-sm">
              <span className="min-w-0 truncate text-ink">{name}</span>
              <span className="flex flex-none items-center gap-2">
                <span className="text-muted-foreground">{money(p.effectivePrice, currency)}</span>
                <button
                  type="button"
                  onClick={() => (quick ? onAdd(p) : onOpen(p))}
                  className="min-h-11 rounded-full border border-primary-ink/40 px-3 text-xs font-semibold text-primary-ink transition-colors hover:bg-accent/60"
                  aria-label={quick ? t("crossSell.addAria", { name }) : t("crossSell.viewAria", { name })}
                >
                  {quick ? t("crossSell.add") : t("crossSell.view")}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Suggested ids → the menu's products that are actually sellable now. */
export function suggestedProducts(menuProducts: MenuProduct[], ids: string[], exclude: string[] = []): MenuProduct[] {
  const byId = new Map(menuProducts.map((p) => [p.id, p]));
  return ids.flatMap((id) => {
    const p = byId.get(id);
    return p && p.inStock && !exclude.includes(id) ? [p] : [];
  }).slice(0, 4);
}
