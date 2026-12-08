/**
 * Shopper-facing strings for the one-click unsubscribe page (#229), in one
 * small bilingual object beside the route — this base has no storefront
 * dictionaries yet.
 */
export const UNSUBSCRIBE_COPY = {
  done: {
    en: { title: "You're unsubscribed", body: "You will not get offers from {store} by email any more. Emails about your own orders are not affected." },
    ar: { title: "تم إلغاء اشتراكك", body: "لن تصلك عروض {store} بالبريد الإلكتروني بعد الآن. رسائل طلباتك لن تتأثر." },
  },
  unknown: {
    en: { title: "Link not recognised", body: "This unsubscribe link is not valid for this store." },
    ar: { title: "رابط غير معروف", body: "رابط إلغاء الاشتراك هذا غير صالح لهذا المتجر." },
  },
} as const;
