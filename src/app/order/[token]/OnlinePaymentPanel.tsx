"use client";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import type { OnlinePaymentState } from "./online-payment-state";

const POLL_MS = 4000;

/**
 * The shopper's view of an online payment (#49): waiting (with the deadline),
 * paid, or expired. It polls the order's status — the row the verified webhook
 * writes — and never trusts the query string Paymob appends on the way back.
 */
export function OnlinePaymentPanel({
  token, slug, initialState, dueLabel,
}: {
  token: string;
  slug: string;
  initialState: OnlinePaymentState;
  /** The deadline, already formatted in the store's timezone and the shopper's language. */
  dueLabel: string | null;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<OnlinePaymentState>(initialState);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}/status?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
      if (!res.ok) return;
      const next = (await res.json()).onlinePayment as OnlinePaymentState | null;
      if (next) setState(next);
    } catch { /* keep polling */ }
  }, [token, slug]);

  useEffect(() => {
    if (state !== "awaiting") return;
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(id);
  }, [refresh, state]);

  if (state === "closed") return null;
  const tone = state === "paid" ? "border-emerald-500/30 bg-emerald-500/10" : state === "expired" ? "border-destructive/30 bg-destructive/10" : "border-primary-ink/15 bg-primary/10";
  return (
    <div role="status" data-testid="online-payment" data-state={state} className={`mt-4 rounded-2xl border px-4 py-3 text-sm font-semibold text-ink ${tone}`}>
      {state === "paid" && t("order.payPaidOnline")}
      {state === "expired" && t("order.payExpired")}
      {state === "awaiting" && (dueLabel ? t("order.payAwaiting", { time: dueLabel }) : t("order.payConfirming"))}
    </div>
  );
}
