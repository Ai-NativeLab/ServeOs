import { normalizePhone } from "./phone";

export type WhatsappOrderSummary = {
  orderNumber: number;
  fulfillmentType: "pickup" | "delivery";
  items: { quantity: number; nameEn: string }[];
  total: string;
};

const MAX_ITEMS = 8;

export function buildOrderWhatsappMessage(order: WhatsappOrderSummary): string {
  const lines = order.items.slice(0, MAX_ITEMS).map((i) => `${i.quantity}x ${i.nameEn}`);
  const remaining = order.items.length - MAX_ITEMS;
  return [
    `Order #${order.orderNumber}`,
    order.fulfillmentType === "delivery" ? "Delivery" : "Pickup",
    ...lines,
    ...(remaining > 0 ? [`+${remaining} more item(s)`] : []),
    `Total: ${order.total}`,
  ].join("\n");
}

export function whatsappChatLink(number: string, text: string): string {
  return `https://wa.me/${number.replace(/^\+/, "")}?text=${encodeURIComponent(text)}`;
}

// ── Merchant → customer (G7, #227) ───────────────────────────────────────────
// Everything above builds the CUSTOMER's message to the store. Below is the
// other direction: a member of staff opening a chat with the customer about an
// order, from the dashboard.

/** Country calling codes for the countries ServeOS validates mobiles for (see ./phone). */
const DIAL_CODE: Record<string, string> = { EG: "20", SA: "966" };

/**
 * A stored customer phone → the digits `wa.me` needs: country code first, no
 * `+`, no leading zeros. Returns null when there is nobody to message.
 *
 * Orders hold phones in three shapes, all handled here:
 *   - local, as typed at checkout:      `01012345678`   → `201012345678`
 *   - international with `+` or `00`:   `+20…`, `0020…` → `20…`
 *   - a WhatsApp order's `wa_id`:       `201012345678`  → unchanged
 * The POS walk-in sentinel (`000000000`) and anything that cannot be a phone
 * number give null, so the caller renders no link rather than a broken one.
 */
export function toWhatsappNumber(phone: string | null | undefined, country: string | null | undefined): string | null {
  if (!phone) return null;
  const clean = normalizePhone(phone);
  const digits = clean.replace(/^\+/, "");
  if (!digits || /^0+$/.test(digits)) return null;
  const dial = DIAL_CODE[country ?? "EG"] ?? DIAL_CODE.EG;

  let international: string;
  if (clean.startsWith("+")) international = digits;
  else if (digits.startsWith("00")) international = digits.slice(2);
  else if (digits.startsWith("0")) international = dial + digits.slice(1);
  // No prefix at all: already international (a wa_id, or a pasted number).
  else international = digits;

  // E.164: at most 15 digits, never a leading zero. Ten is the shortest full
  // number either supported country (or a wa_id) can be.
  return /^[1-9]\d{9,14}$/.test(international) ? international : null;
}

export type CustomerOrderRef = { orderNumber: number; customerName: string; customerPhone: string };

/** The message staff start from — they will add to it; it only has to say who is writing and about what. */
export function buildCustomerOrderMessage(
  order: Pick<CustomerOrderRef, "orderNumber" | "customerName">,
  store: { name: string; defaultLocale?: string | null },
): string {
  return store.defaultLocale?.toLowerCase().startsWith("ar")
    ? `مرحباً ${order.customerName}، معك ${store.name} بخصوص طلبك رقم #${order.orderNumber}.`
    : `Hello ${order.customerName}, this is ${store.name} about your order #${order.orderNumber}.`;
}

/** A click-to-chat link to the customer about this order, or null if their number cannot be messaged. */
export function customerOrderWhatsappLink(
  order: CustomerOrderRef,
  store: { name: string; country?: string | null; defaultLocale?: string | null },
): string | null {
  const number = toWhatsappNumber(order.customerPhone, store.country);
  return number ? whatsappChatLink(number, buildCustomerOrderMessage(order, store)) : null;
}
