"use client";
import Link from "next/link";
import { useActionState } from "react";
import { customerRequestPasswordResetAction } from "../actions";
import { useI18n } from "@/lib/i18n/client";

const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";

export function ForgotPasswordForm() {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(customerRequestPasswordResetAction, undefined);

  return (
    <div className="space-y-4">
      {state?.message ? (
        <p role="status" className="rounded-md border border-border bg-card p-3 text-sm text-ink">{state.message}</p>
      ) : (
        <form action={action} className="space-y-3">
          <div>
            <label htmlFor="forgot-email" className={label}>{t("account.email")}</label>
            <input id="forgot-email" name="email" type="email" required autoComplete="email" className={input} />
          </div>
          {state?.error && <p role="alert" className="text-sm text-status-danger-fg">{state.error}</p>}
          <button disabled={pending} className="w-full rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
            {pending ? t("account.forgot.sending") : t("account.forgot.submit")}
          </button>
        </form>
      )}
      <p className="text-center text-sm">
        <Link href="/account" className="text-muted-foreground underline-offset-4 hover:underline">{t("account.forgot.back")}</Link>
      </p>
    </div>
  );
}
