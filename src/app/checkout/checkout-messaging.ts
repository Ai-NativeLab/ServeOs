/**
 * The checkout's customer-messaging strings and rules (#229), kept out of the
 * form like `checkout-email.ts` and `checkout-whatsapp.ts`: pure, testable, and
 * the shopper-facing strings in ONE small bilingual object. This base has no
 * storefront dictionaries, so they live here until those exist.
 *
 * A store with order emails and campaigns both off sees nothing new: the email
 * field stays the ETA-only field it was, and no offers box is shown.
 */
export type CheckoutMessagingFlags = { fiscalEnabled: boolean; orderEmails: boolean; marketing: boolean };

/** Whether the optional email field is on the form at all. */
export function checkoutEmailOffered(f: CheckoutMessagingFlags): boolean {
  return f.fiscalEnabled || f.orderEmails || f.marketing;
}

export const CHECKOUT_EMAIL_LABELS = {
  fiscal: { en: "Email (optional) — for your tax receipt", ar: "البريد الإلكتروني (اختياري) — لإيصالك الضريبي" },
  updates: { en: "Email (optional) — for your receipt and order updates", ar: "البريد الإلكتروني (اختياري) — للإيصال وتحديثات الطلب" },
  plain: { en: "Email (optional)", ar: "البريد الإلكتروني (اختياري)" },
} as const;

/** The label states what the address is FOR: an address asked for with no
 *  stated purpose reads as a mailing list. Offers have their own box. */
export function checkoutEmailLabel(f: Pick<CheckoutMessagingFlags, "fiscalEnabled" | "orderEmails">): { en: string; ar: string } {
  if (f.orderEmails) return CHECKOUT_EMAIL_LABELS.updates;
  if (f.fiscalEnabled) return CHECKOUT_EMAIL_LABELS.fiscal;
  return CHECKOUT_EMAIL_LABELS.plain;
}
