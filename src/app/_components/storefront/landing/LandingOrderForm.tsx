"use client";
import { useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { CheckoutForm } from "@/app/checkout/CheckoutForm";
import type { Cart } from "@/app/_components/cart";
import { landingCart, inlineOrderable, type LandingCartProduct } from "./landing-cart";

type CheckoutProps = Omit<React.ComponentProps<typeof CheckoutForm>, "fixedCart" | "landingPageId" | "onPlaced" | "initialCart" | "initialPayMethod" | "submitLabel">;

/**
 * The landing page's one-page checkout (#239): pick the option and quantity,
 * then the storefront's own checkout form — posting to the same /api/orders
 * and placeOrder as /checkout — with this page's own one-line cart and its id
 * for attribution. The order is confirmed here; the shopper never leaves.
 */
export function LandingOrderForm({
  product, landingPageId, checkout, buttonLabel,
}: {
  product: LandingCartProduct;
  landingPageId: string;
  checkout: CheckoutProps;
  /** The order form block's "Button label", already in the shopper's language; empty = the checkout's own. */
  buttonLabel?: string;
}) {
  const { t, text, money } = useI18n();
  const firstVariant = product.variants.find((v) => v.inStock) ?? product.variants[0];
  const [variantId, setVariantId] = useState<string | undefined>(firstVariant?.id);
  const [quantity, setQuantity] = useState(1);
  const [placed, setPlaced] = useState<{ statusToken: string; orderNumber: number } | null>(null);
  const cart: Cart = useMemo(
    () => landingCart(product, checkout.branchId, variantId, quantity),
    [product, checkout.branchId, variantId, quantity],
  );

  if (placed) {
    return (
      <div role="status" data-testid="landing-order-placed" className="mt-4 grid gap-2">
        <p className="font-display text-lg font-bold text-ink">{t("landing.placed", { number: placed.orderNumber })}</p>
        <p className="text-sm text-muted-foreground">{t("landing.placedBody")}</p>
        <a href={`/order/${encodeURIComponent(placed.statusToken)}`} className="text-sm font-semibold text-primary-ink underline">{t("landing.track")}</a>
      </div>
    );
  }

  if (!inlineOrderable(product)) {
    return (
      <div className="mt-4 grid gap-3">
        <p className="text-sm text-muted-foreground">{t("landing.unavailable")}</p>
        <a href={`/?product=${encodeURIComponent(product.id)}`} className="text-sm font-semibold text-primary-ink underline">{t("common.backToStore")}</a>
      </div>
    );
  }

  return (
    <div className="mt-4 grid gap-4">
      {product.variants.length > 0 && (
        <label className="grid gap-1 text-sm font-medium">
          {t("landing.option")}
          <select
            className="h-11 rounded-lg border border-border bg-background px-3 text-base"
            value={variantId}
            onChange={(e) => setVariantId(e.target.value)}
          >
            {product.variants.map((v) => (
              <option key={v.id} value={v.id} disabled={!v.inStock}>
                {text(v.nameEn, v.nameAr)} — {money(v.price, checkout.currency)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">{t("landing.quantity")}</span>
        <div className="flex items-center gap-2">
          <button type="button" aria-label={t("common.decreaseQuantity")} className="size-10 rounded-full border border-border text-lg" onClick={() => setQuantity((q) => Math.max(1, q - 1))}>−</button>
          <span aria-live="polite" data-testid="landing-quantity" className="w-8 text-center font-mono">{quantity}</span>
          <button type="button" aria-label={t("common.increaseQuantity")} className="size-10 rounded-full border border-border text-lg" onClick={() => setQuantity((q) => Math.min(99, q + 1))}>+</button>
        </div>
      </div>
      <CheckoutForm {...checkout} fixedCart={cart} landingPageId={landingPageId} onPlaced={setPlaced} submitLabel={buttonLabel || undefined} />
    </div>
  );
}
