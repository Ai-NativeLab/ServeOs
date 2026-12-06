/**
 * The checkout's WhatsApp order-updates opt-in, kept out of the form the same
 * way `checkout-email.ts` is: the rule is pure and testable, and the strings
 * live in ONE small bilingual object so they can move into the storefront
 * dictionaries in a single step.
 *
 * Meta requires a customer's opt-in before a business messages them first, so
 * the box is UNCHECKED by default and nothing is sent unless it is ticked. It
 * is shown only when the store has a connected WhatsApp number
 * (`checkout/page.tsx` computes that); every other store's checkout is
 * byte-for-byte what it was.
 */
export const CHECKOUT_WHATSAPP_COPY = {
  en: {
    label: "Send me updates about this order on WhatsApp",
    hint: "Only about this order. Reply STOP at any time to turn them off.",
  },
  ar: {
    label: "أرسلوا لي تحديثات هذا الطلب على واتساب",
    hint: "لهذا الطلب فقط. أرسل «إيقاف» في أي وقت لإيقافها.",
  },
} as const;

/** The fragment spread into the `/api/orders` body. */
export function checkoutWhatsappPayload(offered: boolean, ticked: boolean): { whatsappOptIn?: true } {
  return offered && ticked ? { whatsappOptIn: true } : {};
}
