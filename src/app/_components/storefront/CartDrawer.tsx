"use client";
import { useState } from "react";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatMoney } from "@/lib/money";
import { cartSubtotal, type Cart } from "../cart";
import { Trash2 } from "lucide-react";

export function CartDrawer({
  cart, slug, currency, preorderOnly, open, onOpenChange, onSetQuantity, onClear,
}: {
  cart: Cart;
  slug: string;
  currency: string;
  preorderOnly: boolean;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onSetQuantity: (index: number, quantity: number) => void;
  onClear: () => void;
}) {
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
      <SheetContent className="flex flex-col gap-0">
        <div className="min-h-0 flex-1 overflow-y-auto">
          <SheetHeader className="flex flex-row items-center justify-between pr-6">
            <SheetTitle>Your cart</SheetTitle>
            {cart.lines.length > 1 && !confirmingClear && (
              <button
                type="button"
                onClick={() => setConfirmingClear(true)}
                className="px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
              >
                Clear all
              </button>
            )}
            {cart.lines.length > 1 && confirmingClear && (
              <div role="group" aria-label="Confirm clearing the cart" className="flex items-center gap-1 text-xs">
                <span className="text-muted-foreground">Remove all items?</span>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmingClear(false);
                    onClear();
                  }}
                  className="rounded-full px-2 py-1 font-semibold text-destructive hover:bg-destructive/10"
                >
                  Clear
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingClear(false)}
                  className="rounded-full px-2 py-1 text-muted-foreground hover:text-ink"
                >
                  Cancel
                </button>
              </div>
            )}
          </SheetHeader>

          {cart.lines.length === 0 && (
            <p className="mt-4 text-sm text-muted-foreground">Cart is empty.</p>
          )}

          <div className="mt-2 flex flex-col divide-y divide-border">
            {cart.lines.map((l, i) => (
              <div key={`${l.productId}-${l.selectedOptionIds.join(".")}`} className="flex items-center justify-between gap-3 py-4">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-sans font-semibold text-ink">{l.nameEn}</div>
                  {l.modifierSummaryEn && (
                    <div className="truncate text-xs text-muted-foreground">{l.modifierSummaryEn}</div>
                  )}
                  <div className="mt-2 inline-flex items-center gap-1 rounded-full border border-border">
                    {/* size-11 (44px) hit area — was a bare glyph with no padding, well under the 44px tap-target minimum */}
                    <button type="button" onClick={() => onSetQuantity(i, l.quantity - 1)} className="grid size-11 place-items-center rounded-full text-base leading-none text-ink transition-colors hover:text-primary-ink" aria-label={`Decrease ${l.nameEn}`}>−</button>
                    <span className="w-4 text-center text-sm font-medium text-ink">{l.quantity}</span>
                    <button type="button" onClick={() => onSetQuantity(i, l.quantity + 1)} className="grid size-11 place-items-center rounded-full text-base leading-none text-ink transition-colors hover:text-primary-ink" aria-label={`Increase ${l.nameEn}`}>+</button>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <div className="font-display font-bold text-ink">
                    {formatMoney(l.unitPrice * l.quantity, currency)}
                  </div>
                  <button
                    type="button"
                    onClick={() => onSetQuantity(i, 0)}
                    className="grid size-11 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive active:scale-95"
                    aria-label={`Remove ${l.nameEn}`}
                    title={`Remove ${l.nameEn}`}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="-mx-6 -mb-6 mt-4 flex-none border-t border-border bg-card px-6 pt-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <div className="flex justify-between font-display font-bold text-ink">
            <span>Subtotal</span>
            <span>{formatMoney(subtotal, currency)}</span>
          </div>

          {preorderOnly && cart.lines.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              The restaurant is closed right now — you&apos;ll pick a time at checkout.
            </p>
          )}

          {cart.lines.length > 0 && (
            <a
              href={`/checkout?slug=${encodeURIComponent(slug)}${cart.branchId ? `&branch=${cart.branchId}` : ""}`}
              className="card-lift mt-4 block rounded-full bg-primary p-3.5 text-center font-sans font-semibold text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.98]"
            >
              Checkout →
            </a>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
