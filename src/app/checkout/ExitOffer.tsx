"use client";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import { CHECKOUT_SESSION_KEY, EXIT_OFFER_ENDPOINT, EXIT_OFFER_EVENT, EXIT_OFFER_SESSION_KEY, IDLE_MS, isExitIntent, mayShow, triggerFor } from "./exit-offer";

/**
 * The exit or idle offer (conversion spec §5): once per session, when the
 * shopper is about to leave checkout — exit intent on a desktop, inactivity
 * on a phone. "Use code" hands the merchant's real coupon to the checkout's
 * coupon field; the discount is the coupon's, through the same engine.
 *
 * The code is not in the page (review #237): when the offer fires it is
 * fetched once from a rate-limited endpoint keyed by this tab's checkout
 * session, and the offer shows only if the server hands one back.
 */
function checkoutSession(): string {
  try {
    const existing = window.sessionStorage.getItem(CHECKOUT_SESSION_KEY);
    if (existing) return existing;
    const id = crypto.randomUUID();
    window.sessionStorage.setItem(CHECKOUT_SESSION_KEY, id);
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

export function ExitOffer({ slug, branchId, messageEn, messageAr }: { slug: string; branchId: string; messageEn: string; messageAr: string }) {
  const { t, text } = useI18n();
  const [couponCode, setCouponCode] = useState<string | null>(null);

  useEffect(() => {
    let alreadyShown = false;
    try { alreadyShown = window.sessionStorage.getItem(EXIT_OFFER_SESSION_KEY) === "1"; } catch { /* storage blocked: show at most once per page */ }
    if (!mayShow({ enabled: true, alreadyShown })) return;
    let done = false;
    const show = () => {
      if (done) return;
      done = true;
      try { window.sessionStorage.setItem(EXIT_OFFER_SESSION_KEY, "1"); } catch { /* ignore */ }
      fetch(EXIT_OFFER_ENDPOINT, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug, branchId, session: checkoutSession() }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { code?: string } | null) => { if (d?.code) setCouponCode(d.code); })
        .catch(() => {});
    };
    const trigger = triggerFor({
      coarsePointer: window.matchMedia?.("(pointer: coarse)").matches ?? false,
      hoverNone: window.matchMedia?.("(hover: none)").matches ?? false,
    });
    if (trigger === "exit_intent") {
      const onOut = (e: MouseEvent) => { if (isExitIntent(e)) show(); };
      document.addEventListener("mouseout", onOut);
      return () => document.removeEventListener("mouseout", onOut);
    }
    let timer = window.setTimeout(show, IDLE_MS);
    const reset = () => { window.clearTimeout(timer); if (!done) timer = window.setTimeout(show, IDLE_MS); };
    const events = ["touchstart", "scroll", "keydown", "input"] as const;
    events.forEach((ev) => window.addEventListener(ev, reset, { passive: true }));
    return () => { window.clearTimeout(timer); events.forEach((ev) => window.removeEventListener(ev, reset)); };
  }, [slug, branchId]);

  if (!couponCode) return null;
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="exit-offer-title" data-testid="exit-offer"
      className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4">
      <div className="w-full max-w-sm rounded-2xl bg-card p-6 shadow-xl">
        <h2 id="exit-offer-title" className="font-display text-lg font-bold text-ink">{text(messageEn, messageAr)}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{t("exitOffer.code", { code: couponCode })}</p>
        <div className="mt-5 flex gap-2">
          <Button className="flex-1 rounded-full" onClick={() => {
            window.dispatchEvent(new CustomEvent(EXIT_OFFER_EVENT, { detail: { code: couponCode } }));
            setCouponCode(null);
          }}>
            {t("exitOffer.use")}
          </Button>
          <Button variant="outline" className="rounded-full" onClick={() => setCouponCode(null)}>{t("exitOffer.dismiss")}</Button>
        </div>
      </div>
    </div>
  );
}
