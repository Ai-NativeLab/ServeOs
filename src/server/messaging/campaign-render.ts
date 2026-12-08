/**
 * Pure rendering for campaign messages (#229), shared by the preview and the
 * worker so the merchant sees exactly what is sent.
 */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const FOOTER = {
  en: "You are receiving this because you agreed to offers from {store}.",
  ar: "تصلك هذه الرسالة لأنك وافقت على تلقي عروض {store}.",
  unsubscribeEn: "Unsubscribe",
  unsubscribeAr: "إلغاء الاشتراك",
};

/** A plain-text body under a store-name header, with an unsubscribe footer in
 *  English and Arabic. Every interpolation is escaped: the merchant writes text,
 *  never markup. */
export function renderCampaignEmail(input: { storeName: string; body: string; unsubscribeUrl: string; locale: "en" | "ar" }): string {
  const dir = input.locale === "ar" ? "rtl" : "ltr";
  const store = escapeHtml(input.storeName);
  const paragraphs = input.body.trim().split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px;color:#1A0F0A;font-size:15px;line-height:1.5;">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const url = escapeHtml(input.unsubscribeUrl);
  return `<!doctype html><html lang="${input.locale}" dir="${dir}"><body style="font-family:sans-serif;background:#FBF7F2;padding:24px;">
  <div dir="${dir}" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E9E0D6;border-radius:12px;padding:24px;">
    <h2 style="margin:0 0 16px;color:#1A0F0A;">${store}</h2>
    ${paragraphs}
    <hr style="border:none;border-top:1px solid #E9E0D6;margin:20px 0 12px;">
    <p style="margin:0;color:#6E6459;font-size:12px;">${escapeHtml(FOOTER.en.replace("{store}", input.storeName))} <a href="${url}">${FOOTER.unsubscribeEn}</a></p>
    <p dir="rtl" lang="ar" style="margin:6px 0 0;color:#6E6459;font-size:12px;">${escapeHtml(FOOTER.ar.replace("{store}", input.storeName))} <a href="${url}">${FOOTER.unsubscribeAr}</a></p>
  </div></body></html>`;
}

/** The template body with its {{n}} variables filled, for the preview. */
export function fillTemplateBody(bodyText: string | null, params: string[]): string | null {
  if (bodyText === null) return null;
  return bodyText.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => params[Number(n) - 1] ?? m);
}

/** Meta rejects a template parameter that is empty or carries newlines, tabs
 *  or four or more consecutive spaces. */
export function isValidTemplateParam(v: string): boolean {
  return v.trim().length > 0 && v.length <= 1024 && !/[\n\t]| {4,}/.test(v);
}
