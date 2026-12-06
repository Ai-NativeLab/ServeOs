"use client";
import Link from "next/link";
import { useActionState } from "react";
import { customerVerifyEmailAction } from "../actions";
import { useI18n } from "@/lib/i18n/client";

/** Success is checked before `usable` for the reason given in ResetPasswordForm:
 *  confirming the address is exactly what makes the link unusable. */
export function VerifyEmailForm({ token, usable }: { token: string; usable: boolean }) {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(customerVerifyEmailAction, undefined);

  if (state?.done) {
    return (
      <div className="mt-4 space-y-4 text-center">
        <p role="status" className="text-sm text-status-ready-fg">{t("account.verify.done")}</p>
        <Link href="/account" className="inline-block rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
          {t("account.verify.toAccount")}
        </Link>
      </div>
    );
  }
  if (!usable) {
    return (
      <div className="mt-4 space-y-4 text-center">
        <p role="alert" className="text-sm text-status-danger-fg">{t("account.verify.invalid")}</p>
        <Link href="/account" className="inline-block rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
          {t("account.verify.toAccount")}
        </Link>
      </div>
    );
  }
  return (
    <form action={action} className="space-y-3">
      <p className="text-center text-sm text-muted-foreground">{t("account.verify.intro")}</p>
      <input type="hidden" name="token" value={token} />
      {state?.error && <p role="alert" className="text-sm text-status-danger-fg">{state.error}</p>}
      <button disabled={pending} className="w-full rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
        {pending ? t("account.verify.confirming") : t("account.verify.submit")}
      </button>
    </form>
  );
}
