import { createI18n, type I18n, type Locale } from "@/lib/i18n";

/**
 * The emails a storefront customer receives about their own account (R7):
 * reset link, verification link, phone code. Every word comes from the
 * storefront dictionaries, in the language the customer was reading the
 * store in when they asked — and the page direction follows it.
 *
 * Pure rendering: no database, no provider. The store name is the only
 * merchant-supplied text and it is escaped wherever it lands in HTML.
 */

export type RenderedEmail = { subject: string; html: string };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** "60 minutes" / "24 hours" — whole hours read as hours. */
export function formatDuration(i18n: I18n, ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 120 && minutes % 60 === 0
    ? i18n.tn("email.duration.hours", minutes / 60)
    : i18n.tn("email.duration.minutes", minutes);
}

function shell(i18n: I18n, heading: string, blocks: string[]): string {
  const align = i18n.dir === "rtl" ? "right" : "left";
  return `<!doctype html><html lang="${i18n.locale}" dir="${i18n.dir}"><body style="font-family:sans-serif;background:#FBF7F2;padding:24px;">
  <div dir="${i18n.dir}" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E9E0D6;border-radius:12px;padding:24px;text-align:${align};">
    <h2 style="margin:0 0 12px;color:#1A0F0A;">${escapeHtml(heading)}</h2>
    ${blocks.join("\n    ")}
  </div></body></html>`;
}

const paragraph = (text: string) => `<p style="margin:0 0 12px;color:#1A0F0A;font-size:14px;line-height:1.6;">${escapeHtml(text)}</p>`;
const footnote = (text: string) => `<p style="margin:12px 0 0;color:#6E6459;font-size:12px;line-height:1.6;">${escapeHtml(text)}</p>`;

/** A button plus the same link in plain sight, for clients that strip buttons. */
function linkBlocks(i18n: I18n, label: string, url: string): string[] {
  const href = escapeHtml(url);
  return [
    `<p style="margin:16px 0;"><a href="${href}" style="display:inline-block;background:#1A0F0A;color:#FFFFFF;text-decoration:none;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:600;">${escapeHtml(label)}</a></p>`,
    footnote(i18n.t("email.linkFallback")),
    `<p dir="ltr" style="margin:4px 0 0;font-size:12px;word-break:break-all;"><a href="${href}" style="color:#6E6459;">${href}</a></p>`,
  ];
}

export function passwordResetEmail(locale: Locale, input: { storeName: string; link: string; ttlMs: number }): RenderedEmail {
  const i18n = createI18n(locale);
  const { t } = i18n;
  return {
    subject: t("email.reset.subject", { store: input.storeName }),
    html: shell(i18n, t("email.reset.heading"), [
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
    html: shell(i18n, t("email.verify.heading"), [
      paragraph(t("email.verify.body", { store: input.storeName })),
      ...linkBlocks(i18n, t("email.verify.cta"), input.link),
      footnote(t("email.verify.expiry", { duration: formatDuration(i18n, input.ttlMs) })),
      footnote(t("email.verify.ignore")),
    ]),
  };
}
