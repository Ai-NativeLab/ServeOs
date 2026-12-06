import { createI18n, isMessageKey, type I18n } from "./index";

const normalise = (s: string) => s.trim().replace(/\s+/g, " ").toLocaleLowerCase();

/** A payment type's name in every language we have — what "left at the default" looks like. */
function defaultNames(type: string): string[] {
  const key = `paymentMethod.${type}`;
  if (!isMessageKey(key)) return [];
  return [createI18n("en").t(key), createI18n("ar").t(key)].map(normalise);
}

/**
 * The name a shopper sees for a payment method.
 *
 * Every configured method has a merchant-entered label, and most merchants
 * leave it as the type's own name ("Vodafone Cash"). That default is
 * translated; anything the merchant actually wrote ("Vodafone Cash – Ahmed",
 * "حساب المحل") is theirs and is shown as written, in either language.
 */
export function paymentMethodLabel(
  i18n: Pick<I18n, "t">,
  method: { type: string; label?: string | null },
): string {
  const key = `paymentMethod.${method.type}`;
  const label = method.label?.trim() ?? "";
  if (!isMessageKey(key)) return label || method.type;
  if (!label || defaultNames(method.type).includes(normalise(label))) return i18n.t(key);
  return label;
}
