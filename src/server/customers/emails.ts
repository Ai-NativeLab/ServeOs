import { createI18n, type Locale } from "@/lib/i18n";
import { emailShell, footnote, formatDuration, linkBlocks, paragraph } from "@/server/email/layout";

/**
 * The link emails a storefront customer receives about their own account
 * (R7): password reset and email verification. Every word comes from the
 * storefront dictionaries, in the language the customer was reading the store
 * in when they asked — and the page direction follows it.
 *
 * Pure rendering: no database, no provider. The store name is the only
 * merchant-supplied text and the layout escapes it wherever it lands.
 */

export type RenderedEmail = { subject: string; html: string };

export function passwordResetEmail(locale: Locale, input: { storeName: string; link: string; ttlMs: number }): RenderedEmail {
  const i18n = createI18n(locale);
  const { t } = i18n;
  return {
    subject: t("email.reset.subject", { store: input.storeName }),
    html: emailShell(i18n, t("email.reset.heading"), [
      paragraph(t("email.reset.body", { store: input.storeName })),
      ...linkBlocks(i18n, t("email.reset.cta"), input.link),
      footnote(t("email.reset.expiry", { duration: formatDuration(i18n, input.ttlMs) })),
      footnote(t("email.reset.ignore")),
    ]),
  };
}

export function emailVerificationEmail(locale: Locale, input: { storeName: string; link: string; ttlMs: number }): RenderedEmail {
  const i18n = createI18n(locale);
  const { t } = i18n;
  return {
    subject: t("email.verify.subject", { store: input.storeName }),
    html: emailShell(i18n, t("email.verify.heading"), [
      paragraph(t("email.verify.body", { store: input.storeName })),
      ...linkBlocks(i18n, t("email.verify.cta"), input.link),
      footnote(t("email.verify.expiry", { duration: formatDuration(i18n, input.ttlMs) })),
      footnote(t("email.verify.ignore")),
    ]),
  };
}
