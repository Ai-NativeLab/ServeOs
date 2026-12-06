import type { I18n } from "@/lib/i18n";

/**
 * The plain transactional layout for emails a storefront customer receives
 * (reset link, verification link, one-time code). Pure string building: the
 * caller supplies an `I18n` for the reader's language, and the document's
 * direction follows it. Every piece of text passes through `escapeHtml`.
 */

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** "60 minutes" / "24 hours", as it reads after "expires in …". Whole hours read as hours. */
export function formatDuration(i18n: I18n, ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 120 && minutes % 60 === 0
    ? i18n.tn("email.duration.hours", minutes / 60)
    : i18n.tn("email.duration.minutes", minutes);
}

export function emailShell(i18n: I18n, heading: string, blocks: string[]): string {
  const align = i18n.dir === "rtl" ? "right" : "left";
  return `<!doctype html><html lang="${i18n.locale}" dir="${i18n.dir}"><body style="font-family:sans-serif;background:#FBF7F2;padding:24px;">
  <div dir="${i18n.dir}" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E9E0D6;border-radius:12px;padding:24px;text-align:${align};">
    <h2 style="margin:0 0 12px;color:#1A0F0A;">${escapeHtml(heading)}</h2>
    ${blocks.join("\n    ")}
  </div></body></html>`;
}

export const paragraph = (text: string) =>
  `<p style="margin:0 0 12px;color:#1A0F0A;font-size:14px;line-height:1.6;">${escapeHtml(text)}</p>`;

export const footnote = (text: string) =>
  `<p style="margin:12px 0 0;color:#6E6459;font-size:12px;line-height:1.6;">${escapeHtml(text)}</p>`;

/** A button plus the same link in plain sight, for clients that strip buttons. */
export function linkBlocks(i18n: I18n, label: string, url: string): string[] {
  const href = escapeHtml(url);
  return [
    `<p style="margin:16px 0;"><a href="${href}" style="display:inline-block;background:#1A0F0A;color:#FFFFFF;text-decoration:none;border-radius:8px;padding:10px 18px;font-size:14px;font-weight:600;">${escapeHtml(label)}</a></p>`,
    footnote(i18n.t("email.linkFallback")),
    `<p dir="ltr" style="margin:4px 0 0;font-size:12px;word-break:break-all;"><a href="${href}" style="color:#6E6459;">${href}</a></p>`,
  ];
}

/** A one-time code, large and left-to-right in either language. */
export const codeBlock = (code: string) =>
  `<p dir="ltr" style="margin:16px 0;font-family:monospace;font-size:28px;font-weight:700;letter-spacing:6px;color:#1A0F0A;">${escapeHtml(code)}</p>`;
