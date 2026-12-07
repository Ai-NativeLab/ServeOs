import { createI18n, type I18n } from "./i18n";

export type WhatsappOrderSummary = {
  orderNumber: number;
  fulfillmentType: "pickup" | "delivery" | "shipping";
  items: { quantity: number; nameEn: string; nameAr?: string | null }[];
  total: string;
};

const MAX_ITEMS = 8;

/**
 * The message prefilled into a WhatsApp chat with the store.
 *
 * Written in the shopper's language — it is the shopper who reads it before
 * tapping send — with the Arabic product names in Arabic (falling back to the
 * English name where a product has none). Without an `i18n` it is English, as
 * it always was.
 */
export function buildOrderWhatsappMessage(
  order: WhatsappOrderSummary,
  i18n: Pick<I18n, "t" | "tn" | "text"> = createI18n("en"),
): string {
  const { t, tn, text } = i18n;
  const lines = order.items.slice(0, MAX_ITEMS)
    .map((i) => t("whatsapp.line", { quantity: i.quantity, name: text(i.nameEn, i.nameAr) }));
  const remaining = order.items.length - MAX_ITEMS;
  return [
    t("whatsapp.order", { number: order.orderNumber }),
    t(order.fulfillmentType === "shipping" ? "whatsapp.shipping" : order.fulfillmentType === "delivery" ? "whatsapp.delivery" : "whatsapp.pickup"),
    ...lines,
    ...(remaining > 0 ? [tn("whatsapp.more", remaining)] : []),
    t("whatsapp.total", { total: order.total }),
  ].join("\n");
}

export function whatsappChatLink(number: string, text: string): string {
  return `https://wa.me/${number.replace(/^\+/, "")}?text=${encodeURIComponent(text)}`;
}
