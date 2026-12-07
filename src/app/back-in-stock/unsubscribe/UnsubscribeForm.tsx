"use client";
import { useActionState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { unsubscribeBackInStockAction } from "@/app/_components/storefront/stock-alert-actions";

export function UnsubscribeForm({ token, usable, storeName }: { token: string; usable: boolean; storeName: string }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(unsubscribeBackInStockAction, undefined);

  if (state?.done) {
    return <p role="status" className="mt-4 text-center text-sm text-status-ready-fg">{t("stockAlert.unsub.done", { store: storeName })}</p>;
  }
  if (!usable) {
    return <p role="alert" className="mt-4 text-center text-sm text-status-danger-fg">{t("stockAlert.unsub.invalid")}</p>;
  }
  return (
    <form action={action} className="space-y-3">
      <p className="text-center text-sm text-muted-foreground">{t("stockAlert.unsub.body", { store: storeName })}</p>
      <input type="hidden" name="token" value={token} />
      {state?.error && <p role="alert" className="text-sm text-status-danger-fg">{state.error}</p>}
      <button disabled={pending} className="w-full rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
        {t("stockAlert.unsub.confirm")}
      </button>
    </form>
  );
}
