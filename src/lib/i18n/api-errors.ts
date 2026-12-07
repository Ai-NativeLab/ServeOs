import { isMessageKey, type I18n, type MessageKey } from "./index";

/**
 * Refusals whose message carries data the dictionary cannot know — a product
 * name, a minimum amount, a country's number format, which prescription step
 * is missing. The route words these itself, in the language the request
 * declared, so its text is used as sent.
 */
const SERVER_WORDED = new Set(["out_of_stock", "minimum_order_not_met", "invalid_phone", "rx_required", "quota_exceeded", "coupon_minimum_not_met", "checkout_field_required", "checkout_field_invalid"]);

/**
 * What to show a shopper when an API call is refused.
 *
 * Routes answer `{ error, code }`. The words come from the dictionary, looked
 * up by `code` (`apiError.<code>`), so they are in the page's language even
 * when a route answered in English. A code with no entry falls back to the
 * route's text for an English reader and to a generic Arabic line otherwise —
 * an Arabic shopper is never shown an English sentence.
 */
export function apiErrorMessage(
  i18n: Pick<I18n, "t" | "locale">,
  body: { code?: string | null; error?: string | null } | null | undefined,
  fallback: MessageKey = "common.somethingWrong",
): string {
  const code = body?.code ?? "";
  const text = body?.error?.trim() ?? "";
  const key = `apiError.${code}`;
  if (code && isMessageKey(key)) return i18n.t(key);
  if (code && SERVER_WORDED.has(code) && text) return text;
  if (i18n.locale === "en" && text) return text;
  return i18n.t(fallback);
}
