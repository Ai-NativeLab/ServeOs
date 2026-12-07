"use client";
import { useActionState, useEffect, useState } from "react";
import { BellRing } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { backInStockAccountEmailAction, requestBackInStockAction } from "./stock-alert-actions";

/**
 * G9: shown in place of "add" on an out-of-stock product. A signed-in customer
 * with a verified email is subscribed with that address; anyone else types one.
 * One email is sent when the product is back, with an unsubscribe link.
 */
export function BackInStockForm({ productId }: { productId: string }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(requestBackInStockAction.bind(null, productId), undefined);
  const [accountEmail, setAccountEmail] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let live = true;
    backInStockAccountEmailAction().then((e) => { if (live) setAccountEmail(e); }).catch(() => { if (live) setAccountEmail(null); });
    return () => { live = false; };
  }, []);

  if (state?.ok) {
    return <p role="status" className="mt-5 rounded-xl bg-accent/60 px-3.5 py-2.5 text-sm text-ink">{t("stockAlert.done")}</p>;
  }

  return (
    <form action={action} className="mt-5 grid gap-2 rounded-xl border border-border p-3.5" aria-labelledby={`bis-${productId}`}>
      <p id={`bis-${productId}`} className="flex items-center gap-2 text-sm font-medium text-ink">
        <BellRing className="size-4" aria-hidden />{t("stockAlert.cta")}
      </p>
      <p className="text-xs text-muted-foreground">{t("stockAlert.prompt")}</p>
      {accountEmail ? (
        <p className="text-sm text-ink">{t("stockAlert.accountEmail", { email: accountEmail })}</p>
      ) : (
        <label className="grid gap-1 text-sm">
          <span className="sr-only">{t("stockAlert.emailLabel")}</span>
          <input
            type="email" name="email" required autoComplete="email" inputMode="email" dir="ltr"
            placeholder={t("stockAlert.emailLabel")}
            className="h-10 rounded-xl border border-input bg-card px-3 text-sm text-ink"
          />
        </label>
      )}
      {state?.error && <p role="alert" className="text-sm text-destructive">{state.error}</p>}
      <button
        type="submit" disabled={pending || accountEmail === undefined}
        className="justify-self-start rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-50"
      >
        {t("stockAlert.submit")}
      </button>
    </form>
  );
}
