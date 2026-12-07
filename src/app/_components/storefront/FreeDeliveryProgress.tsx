"use client";
import { useI18n } from "@/lib/i18n/client";

/**
 * How far the cart is from the store's free-delivery threshold (#225, spec
 * §10). `subtotal` is the cart before any promotion — the same figure
 * placeOrder measures the threshold against.
 */
export function FreeDeliveryProgress({ subtotal, threshold, currency }: { subtotal: number; threshold: number; currency: string }) {
  const { t, money } = useI18n();
  const reached = subtotal >= threshold;
  const percent = Math.min(100, (subtotal / threshold) * 100);
  return (
    <div className="mt-3" data-testid="free-delivery-progress">
      <p className="text-xs font-medium text-ink">
        {reached
          ? t("cart.freeDeliveryReached")
          : t("cart.freeDeliveryProgress", { amount: money(Math.round((threshold - subtotal) * 100) / 100, currency) })}
      </p>
      <div
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
        role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}
      >
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
