"use client";
import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { apiErrorMessage } from "@/lib/i18n/api-errors";
import type { OnlinePaymentState } from "./online-payment-state";

const POLL_MS = 4000;

/**
 * The shopper's view of an online payment (#49): waiting (with the deadline),
 * paid, or expired. It polls the order's status — the row the verified webhook
 * writes — and never trusts the query string Paymob appends on the way back.
 */
export function OnlinePaymentPanel({
  token, slug, initialState, dueLabel, initialInFlight = false,
}: {
  token: string;
  slug: string;
  initialState: OnlinePaymentState;
  /** The deadline, already formatted in the store's timezone and the shopper's language. */
  dueLabel: string | null;
  /** The shopper was sent to pay moments ago: say "confirming", don't offer to pay again yet. */
  initialInFlight?: boolean;
}) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<OnlinePaymentState>(initialState);
  const [inFlight, setInFlight] = useState(initialInFlight);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function payNow() {
    setStarting(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}/pay?slug=${encodeURIComponent(slug)}&locale=${locale}`, { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as { checkoutUrl?: string; code?: string; error?: string };
      // The server checked the host; https is the browser's own belt-and-braces.
      const url = data.checkoutUrl ?? "";
      // https only — except on a plain-http local dev page (the fake gateway's stand-in).
      if (res.ok && (url.startsWith("https://") || (window.location.protocol === "http:" && url.startsWith("http://")))) {
        window.location.assign(url);
        return;
      }
      setError(res.status === 502 ? t("order.payFailed") : apiErrorMessage({ t, locale }, data, "order.payFailed"));
      void refresh();
    } catch {
      setError(t("order.payFailed"));
    }
    setStarting(false);
  }

  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}/status?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { onlinePayment?: OnlinePaymentState | null; paymentInFlight?: boolean };
      if (data.onlinePayment) setState(data.onlinePayment);
      setInFlight(data.paymentInFlight === true);
    } catch { /* keep polling */ }
  }, [token, slug]);

  useEffect(() => {
    if (state !== "awaiting") return;
    const id = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(id);
  }, [refresh, state]);

  if (state === "closed") return null;
  const tone = state === "paid" || state === "deposit_paid" ? "border-emerald-500/30 bg-emerald-500/10" : state === "expired" ? "border-destructive/30 bg-destructive/10" : "border-primary-ink/15 bg-primary/10";
  return (
    <div role="status" data-testid="online-payment" data-state={state} className={`mt-4 rounded-2xl border px-4 py-3 text-sm font-semibold text-ink ${tone}`}>
      {state === "paid" && t("order.payPaidOnline")}
      {state === "deposit_paid" && t("order.payDepositPaidOnline")}
      {state === "expired" && t("order.payExpired")}
      {state === "awaiting" && (
        <>
          <p>{inFlight ? t("order.payConfirming") : dueLabel ? t("order.payAwaiting", { time: dueLabel }) : t("order.payConfirming")}</p>
          {!inFlight && <button
            type="button"
            onClick={payNow}
            disabled={starting}
            className="mt-3 inline-flex min-h-11 items-center rounded-full bg-primary px-5 py-2 text-sm font-semibold text-primary-foreground transition-all hover:bg-primary/90 active:scale-[0.98] disabled:opacity-60"
          >
            {starting ? t("order.payStarting") : t("order.payNow")}
          </button>}
          {error && <p role="alert" className="mt-2 text-xs font-medium text-destructive">{error}</p>}
        </>
      )}
    </div>
  );
}
