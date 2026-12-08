/**
 * The checkout's MARKETING opt-in (#229): strings and the payload rule, in one
 * small bilingual module next to the checkout (this base has no storefront
 * dictionaries). Pure and dependency-free, because the SERVER imports it too:
 * `recordCheckoutConsent` renders the very same sentence from the same inputs
 * and stores THAT as the wording agreed to — never text sent by the browser.
 *
 * Separate from, and never bundled with, the order-updates box: Meta asks for
 * opt-in per message category and that it name the business.
 */
export type MarketingCopyInput = { storeName: string; whatsapp: boolean };

export function checkoutMarketingCopy({ storeName, whatsapp }: MarketingCopyInput): { en: string; ar: string; hintEn: string; hintAr: string } {
  const store = storeName.trim() || "this store";
  return whatsapp
    ? {
        en: `Send me offers from ${store} by WhatsApp or email`,
        ar: `أرسلوا لي عروض ${store} على واتساب أو بالبريد الإلكتروني`,
        hintEn: "Optional. Reply STOP on WhatsApp or use the unsubscribe link in any email to stop.",
        hintAr: "اختياري. أرسل «إيقاف» على واتساب أو استخدم رابط إلغاء الاشتراك في أي رسالة بريد لإيقافها.",
      }
    : {
        en: `Send me offers from ${store} by email`,
        ar: `أرسلوا لي عروض ${store} بالبريد الإلكتروني`,
        hintEn: "Optional. Use the unsubscribe link in any email to stop.",
        hintAr: "اختياري. استخدم رابط إلغاء الاشتراك في أي رسالة بريد لإيقافها.",
      };
}

/** The fragment spread into the `/api/orders` body: a literal `true` or nothing. */
export function checkoutMarketingPayload(offered: boolean, ticked: boolean): { marketingOptIn?: true } {
  return offered && ticked ? { marketingOptIn: true } : {};
}
