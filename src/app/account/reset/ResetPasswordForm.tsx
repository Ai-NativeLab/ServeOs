"use client";
import Link from "next/link";
import { useActionState } from "react";
import { customerResetPasswordAction } from "../actions";
import { useI18n } from "@/lib/i18n/client";

const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";

export function ResetPasswordForm({ token }: { token: string }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(customerResetPasswordAction, undefined);

  if (state?.done) {
    return (
      <div className="mt-4 space-y-4 text-center">
        <p role="status" className="text-sm text-status-ready-fg">{t("account.reset.done")}</p>
        <Link href="/account" className="inline-block rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
          {t("account.reset.signIn")}
        </Link>
      </div>
    );
  }
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="token" value={token} />
      <div>
        <label htmlFor="reset-password" className={label}>{t("account.passwordNew")}</label>
        <input id="reset-password" name="password" type="password" minLength={8} required autoComplete="new-password" className={input} />
      </div>
      {state?.error && <p role="alert" className="text-sm text-status-danger-fg">{state.error}</p>}
      <button disabled={pending} className="w-full rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
        {pending ? t("account.saving") : t("account.reset.submit")}
      </button>
    </form>
  );
}
