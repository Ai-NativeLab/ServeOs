"use client";
import { useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { Button } from "@/components/ui/button";
import type { PostPurchaseOffer } from "@/server/conversion/post-purchase";
import { acceptPostPurchaseAction, type PostPurchaseResult } from "./post-purchase-actions";

/** The one-time post-purchase offer (conversion spec §4). */
export function PostPurchaseCard({
  token, offer, currency, delivery,
}: { token: string; offer: PostPurchaseOffer; currency: string; delivery: boolean }) {
  const { t, money, text } = useI18n();
  const [state, setState] = useState<"idle" | "busy" | PostPurchaseResult>("idle");
  const name = text(offer.nameEn, offer.nameAr);
  const price = money(offer.unitPrice, currency);
  return (
    <section className="card-lift mt-6 rounded-2xl border border-primary-ink/20 bg-primary/5 p-5" data-testid="post-purchase">
      <div className="eyebrow text-primary-ink">{t("postPurchase.title")}</div>
      <p className="mt-2 text-sm text-ink">{t(delivery ? "postPurchase.body" : "postPurchase.bodyPickup", { name, price })}</p>
      {offer.couponCode && <p className="mt-1 text-xs text-muted-foreground">{t("postPurchase.coupon", { code: offer.couponCode })}</p>}
      {typeof state === "object" && state.ok ? (
        <p className="mt-3 text-sm font-semibold text-ink" role="status">
          <a className="underline" href={`/order/${state.statusToken}`}>{t("postPurchase.added", { number: state.orderNumber })}</a>
        </p>
      ) : typeof state === "object" ? (
        <p className="mt-3 text-sm text-destructive" role="status">{t("postPurchase.unavailable")}</p>
      ) : (
        <Button
          className="mt-3 rounded-full"
          disabled={state === "busy"}
          onClick={async () => {
            setState("busy");
            try {
              setState(await acceptPostPurchaseAction(token));
            } catch {
              setState({ ok: false });
            }
          }}
        >
          {t("postPurchase.accept")}
        </Button>
      )}
    </section>
  );
}
