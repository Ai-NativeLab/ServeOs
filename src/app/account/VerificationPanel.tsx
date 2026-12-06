"use client";
import { useActionState, useState, useTransition } from "react";
import {
  customerConfirmPhoneAction, customerResendVerificationAction, customerStartPhoneVerificationAction,
} from "./actions";
import { useI18n } from "@/lib/i18n/client";

const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const label = "mb-1 block text-xs font-medium text-muted-foreground";
const quietButton = "rounded-md border border-border px-3 py-1.5 text-sm text-ink hover:bg-secondary disabled:opacity-60";
const badge = "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium";

type Notice = { error?: string; message?: string };

/**
 * Where a signed-in customer sees whether their email and phone are confirmed
 * and finishes whichever is not. Nothing here gates ordering — it is a status
 * and two optional chores.
 */
export function VerificationPanel({ email, emailVerified, phone, phoneCheck, phoneCodePending }: {
  email: string; emailVerified: boolean; phone: string | null;
  /** "verified": a code reached the number itself. "confirmed": the customer
   *  confirmed it with a code sent to their email. Shown under different words. */
  phoneCheck: "verified" | "confirmed" | "none";
  /** A code was already sent and is still waiting to be entered. */
  phoneCodePending: boolean;
}) {
  const { t } = useI18n();
  const [emailNotice, setEmailNotice] = useState<Notice>({});
  const [phoneNotice, setPhoneNotice] = useState<Notice>({});
  const [codeRequested, setCodeRequested] = useState(phoneCodePending);
  const [resending, startResend] = useTransition();
  const [sendingCode, startSendCode] = useTransition();
  const [confirmState, confirmAction, confirming] = useActionState(customerConfirmPhoneAction, undefined);
  const phoneDone = phoneCheck !== "none";

  const resend = () => startResend(async () => setEmailNotice(await customerResendVerificationAction()));
  const sendCode = () => startSendCode(async () => {
    const result = await customerStartPhoneVerificationAction();
    setPhoneNotice(result);
    if (!result.error) setCodeRequested(true);
  });

  return (
    <div className="divide-y rounded-xl border bg-card">
      <div className="space-y-2 px-4 py-3" data-testid="email-verification">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span dir="ltr" className="text-sm font-medium text-ink">{email}</span>
          {emailVerified
            ? <span className={`${badge} bg-status-ready/15 text-status-ready-fg`}>{t("account.emailVerified")}</span>
            : (
              <button type="button" onClick={resend} disabled={resending} className={quietButton}>
                {resending ? t("account.sending") : t("account.resendVerification")}
              </button>
            )}
        </div>
        {!emailVerified && <p className="text-xs text-muted-foreground">{t("account.emailUnverified")}</p>}
        {emailNotice.message && <p role="status" className="text-sm text-status-ready-fg">{emailNotice.message}</p>}
        {emailNotice.error && <p role="alert" className="text-sm text-status-danger-fg">{emailNotice.error}</p>}
      </div>

      <div className="space-y-2 px-4 py-3" data-testid="phone-verification">
        {!phone ? (
          <p className="text-xs text-muted-foreground">{t("account.phoneMissing")}</p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span dir="ltr" className="font-mono text-sm text-ink">{phone}</span>
              {phoneDone
                ? (
                  <span className={`${badge} bg-status-ready/15 text-status-ready-fg`}>
                    {phoneCheck === "verified" ? t("account.phoneVerifiedHandset") : t("account.phoneVerified")}
                  </span>
                )
                : (
                  // A code is only sent once the email is confirmed.
                  <button type="button" onClick={sendCode} disabled={sendingCode || !emailVerified} className={quietButton}>
                    {sendingCode ? t("account.sending") : t("account.sendPhoneCode")}
                  </button>
                )}
            </div>
            {!phoneDone && (
              <p className="text-xs text-muted-foreground">
                {emailVerified ? t("account.phoneUnverified") : t("account.phoneNeedsEmail")}
              </p>
            )}
            {phoneNotice.message && <p role="status" className="text-sm text-ink">{phoneNotice.message}</p>}
            {phoneNotice.error && <p role="alert" className="text-sm text-status-danger-fg">{phoneNotice.error}</p>}
            {!phoneDone && codeRequested && (
              <form action={confirmAction} className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1">
                  <label htmlFor="phone-code" className={label}>{t("account.phoneCode")}</label>
                  <input
                    id="phone-code" name="code" dir="ltr" inputMode="numeric" autoComplete="one-time-code"
                    pattern="[0-9]{6}" maxLength={6} required className={`${input} font-mono tracking-widest`}
                  />
                </div>
                <button disabled={confirming} className="rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60">
                  {confirming ? t("account.checking") : t("account.confirmPhoneCode")}
                </button>
              </form>
            )}
            {confirmState?.error && <p role="alert" className="text-sm text-status-danger-fg">{confirmState.error}</p>}
          </>
        )}
      </div>
    </div>
  );
}
