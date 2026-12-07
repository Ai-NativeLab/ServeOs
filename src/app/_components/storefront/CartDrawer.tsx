"use client";
import { useState } from "react";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useI18n } from "@/lib/i18n/client";
import { cartSubtotal, lineName, lineSummary, type Cart } from "../cart";
import { Trash2 } from "lucide-react";
import { FreeDeliveryProgress } from "./FreeDeliveryProgress";
import { CrossSellStrip } from "./CrossSellStrip";
import type { MenuProduct } from "./ProductCard";

export function CartDrawer({
  cart, slug, currency, preorderOnly, open, onOpenChange, onSetQuantity, onClear, freeDeliveryThreshold = null,
  suggestions = [], onAddSuggestion, onOpenSuggestion,
}: {
  cart: Cart;
  slug: string;
  currency: string;
  preorderOnly: boolean;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSetQuantity: (index: number, quantity: number) => void;
  onClear: () => void;
  /** The lowest live automatic free-delivery threshold (#225), or null when
   *  the store has none. Judged against the cart before any promotion, the
   *  same subtotal placeOrder measures it on. */
  freeDeliveryThreshold?: number | null;
  /** Cross-sell (conversion spec §4): sellable suggestions, possibly none. */
  suggestions?: MenuProduct[];
  onAddSuggestion?: (p: MenuProduct) => void;
  onOpenSuggestion?: (p: MenuProduct) => void;
}) {
  const { t, money, locale } = useI18n();
  const subtotal = cartSubtotal(cart.lines);
  // "Clear all" is destructive, so it takes a second, explicit tap.
  const [confirmingClear, setConfirmingClear] = useState(false);
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) setConfirmingClear(false);
        onOpenChange(o);
      }}
    >
      <SheetContent className="flex flex-col gap-0" closeLabel={t("common.close")}>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SheetHeader className="flex flex-row items-center justify-between pe-6">
            <SheetTitle>{t("cart.title")}</SheetTitle>
            {cart.lines.length > 1 && !confirmingClear && (
              <button
                type="button"
                onClick={() => setConfirmingClear(true)}
                className="px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
              >
                {t("cart.clearAll")}
              </button>
            )}
            {cart.lines.length > 1 && confirmingClear && (
              <div role="group" aria-label={t("cart.confirmClearAria")} className="flex items-center gap-1 text-xs">
                <span className="text-muted-foreground">{t("cart.removeAllQuestion")}</span>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmingClear(false);
                    onClear();
                  }}
                  className="rounded-full px-2 py-1 font-semibold text-destructive hover:bg-destructive/10"
                >
                  {t("cart.clear")}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingClear(false)}
                  className="rounded-full px-2 py-1 text-muted-foreground hover:text-ink"
                >
                  {t("common.cancel")}
                </button>
              </div>
            )}
          </SheetHeader>

          {cart.lines.length === 0 && (
            <p className="mt-4 text-sm text-muted-foreground">{t("cart.empty")}</p>
          )}

          <div className="mt-2 flex flex-col divide-y divide-border">
            {cart.lines.map((l, i) => {
              const name = lineName(l, locale);
              const summary = lineSummary(l, locale);
              return (
              <div key={`${l.productId}-${l.selectedOptionIds.join(".")}`} className="flex items-center justify-between gap-3 py-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-sans font-semibold text-ink">{name}</div>
                  {summary && (
                    <div className="truncate text-xs text-muted-foreground">{summary}</div>
                  )}
                  <div className="mt-2 inline-flex items-center gap-1 rounded-full border border-border">
                    {/* size-11 (44px) hit area — was a bare glyph with no padding, well under the 44px tap-target minimum */}
                    <button type="button" onClick={() => onSetQuantity(i, l.quantity - 1)} className="grid size-11 place-items-center rounded-full text-base leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("cart.decreaseAria", { name })}>−</button>
                    <span className="w-4 text-center text-sm font-medium text-ink">{l.quantity}</span>
                    <button type="button" onClick={() => onSetQuantity(i, l.quantity + 1)} className="grid size-11 place-items-center rounded-full text-base leading-none text-ink transition-colors hover:text-primary-ink" aria-label={t("cart.increaseAria", { name })}>+</button>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <div className="font-display font-bold text-ink">
                    {money(l.unitPrice * l.quantity, currency)}
                  </div>
                  <button
                    type="button"
                    onClick={() => onSetQuantity(i, 0)}
                    className="grid size-11 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive active:scale-95"
                    aria-label={t("cart.removeAria", { name })}
                    title={t("cart.removeAria", { name })}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
          {cart.lines.length > 0 && (
            <CrossSellStrip
              title="crossSell.cartTitle" products={suggestions} currency={currency}
              onAdd={(p) => onAddSuggestion?.(p)} onOpen={(p) => onOpenSuggestion?.(p)}
            />
          )}
        </div>

        <div className="-mx-6 -mb-6 mt-4 flex-none border-t border-border bg-card px-6 pt-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <div className="flex justify-between font-display font-bold text-ink">
            <span>{t("cart.subtotal")}</span>
            <span>{money(subtotal, currency)}</span>
          </div>

          {freeDeliveryThreshold !== null && freeDeliveryThreshold > 0 && cart.lines.length > 0 && (
            <FreeDeliveryProgress subtotal={subtotal} threshold={freeDeliveryThreshold} currency={currency} />
          )}

          {preorderOnly && cart.lines.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              {t("cart.closedNotice")}
            </p>
          )}

          {cart.lines.length > 0 && (
            <a
              href={`/checkout?slug=${encodeURIComponent(slug)}${cart.branchId ? `&branch=${cart.branchId}` : ""}`}
              className="card-lift mt-4 block rounded-full bg-primary p-3.5 text-center font-sans font-semibold text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.98]"
            >
              {t("cart.checkout")}
            </a>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
