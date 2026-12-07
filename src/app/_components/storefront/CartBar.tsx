"use client";
import { useI18n } from "@/lib/i18n/client";

export function CartBar({ count, subtotal, onOpen, currency }: { count: number; subtotal: number; onOpen: () => void; currency: string }) {
  const { t, tn, money } = useI18n();
  if (count === 0) return null;
  return (
    <div className="fixed inset-x-4 bottom-0 z-20 pb-[calc(env(safe-area-inset-bottom)+1rem)] sm:inset-x-auto sm:start-auto sm:end-6 sm:w-80">
      <button
        type="button"
        onClick={onOpen}
        className="card-lift flex w-full items-center justify-between rounded-[var(--sf-button-radius,9999px)] bg-primary px-5 py-3.5 text-primary-foreground transition-transform active:scale-[0.98]"
      >
        <span className="font-sans font-semibold">
          {tn("cart.viewCart", count)}
        </span>
        <span className="font-display font-bold">{t("cart.total", { amount: money(subtotal, currency) })}</span>
      </button>
    </div>
  );
}
