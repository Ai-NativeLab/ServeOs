import { eq } from "drizzle-orm";
import type { db } from "@/db/client";
import { buildTenantUrl } from "@/lib/urls";
import { customers } from "@/server/customers/schema";
import { notificationOutbox } from "@/server/notifications/schema";
import { readMessagingSettings } from "./settings";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * TRANSACTIONAL order emails (#229) — about the customer's OWN order, never an
 * offer. Queued on the caller's tx (the order insert or the status change) as
 * a `notification_outbox` row, so the existing five-minute worker delivers it
 * with its retries, idempotency key and audit event.
 *
 * Sent only when ALL hold: the store turned order emails on; the order is not
 * a POS sale (the till records no customer contact); and the customer gave an
 * address — typed at checkout (`orders.customer_email`) or their signed-in
 * account's. No consent beyond that is needed for a message about their own
 * order; marketing is a different table and a different box.
 */
export type OrderEmailEvent = "placed" | "confirmed" | "ready" | "out_for_delivery" | "cancelled" | "rejected";
export const ORDER_EMAIL_EVENTS: readonly OrderEmailEvent[] = ["placed", "confirmed", "ready", "out_for_delivery", "cancelled", "rejected"];

type Locale = "en" | "ar";

const COPY: Record<Locale, { subject: Record<OrderEmailEvent, string>; line: Record<OrderEmailEvent, string>; track: string; footer: string }> = {
  en: {
    subject: {
      placed: "{store}: we received your order #{n}",
      confirmed: "{store}: order #{n} is confirmed",
      ready: "{store}: order #{n} is ready",
      out_for_delivery: "{store}: order #{n} is on its way",
      cancelled: "{store}: order #{n} was cancelled",
      rejected: "{store}: order #{n} could not be accepted",
    },
    line: {
      placed: "Thank you — we received your order #{n} and will confirm it shortly.",
      confirmed: "Your order #{n} is confirmed and being prepared.",
      ready: "Your order #{n} is ready.",
      out_for_delivery: "Your order #{n} is on its way to you.",
      cancelled: "Your order #{n} was cancelled.",
      rejected: "Sorry — we could not accept your order #{n}.",
    },
    track: "Track your order",
    footer: "You are receiving this because you placed this order with {store}.",
  },
  ar: {
    subject: {
      placed: "{store}: استلمنا طلبك رقم {n}",
      confirmed: "{store}: تم تأكيد طلبك رقم {n}",
      ready: "{store}: طلبك رقم {n} جاهز",
      out_for_delivery: "{store}: طلبك رقم {n} في الطريق إليك",
      cancelled: "{store}: تم إلغاء طلبك رقم {n}",
      rejected: "{store}: تعذّر قبول طلبك رقم {n}",
    },
    line: {
      placed: "شكرًا لك — استلمنا طلبك رقم {n} وسنؤكده قريبًا.",
      confirmed: "تم تأكيد طلبك رقم {n} وجارٍ تحضيره.",
      ready: "طلبك رقم {n} جاهز.",
      out_for_delivery: "طلبك رقم {n} في الطريق إليك.",
      cancelled: "تم إلغاء طلبك رقم {n}.",
      rejected: "نأسف — تعذّر قبول طلبك رقم {n}.",
    },
    track: "تتبّع طلبك",
    footer: "تصلك هذه الرسالة لأنك طلبت من {store}.",
  },
};

const fill = (s: string, store: string, n: number) => s.replaceAll("{store}", store).replaceAll("{n}", String(n));

/** Orders carry no locale on this base, so the store's default chooses. */
export function orderEmailLocale(orderLocale: string | null | undefined, storeDefault: string): Locale {
  const pickFrom = (orderLocale ?? storeDefault).toLowerCase();
  return pickFrom.startsWith("ar") ? "ar" : "en";
}

export function orderEmailSubject(event: OrderEmailEvent, locale: Locale, storeName: string, orderNumber: number): string {
  return fill(COPY[locale].subject[event], storeName, orderNumber);
}

export async function enqueueOrderEmail(
  tx: Tx,
  order: { id: string; channel: string; orderNumber: number; statusToken: string; customerEmail: string | null; customerId: string | null },
  event: OrderEmailEvent,
  tenant: { id: string; name: string; slug: string; defaultLocale: string; contactEmail: string | null },
): Promise<void> {
  if (order.channel === "pos") return;
  const settings = await readMessagingSettings(tx, tenant.id);
  if (!settings.orderEmailsEnabled) return;

  let to = order.customerEmail?.trim() || null;
  if (!to && order.customerId) {
    const [c] = await tx.select({ email: customers.email }).from(customers).where(eq(customers.id, order.customerId)).limit(1);
    to = c?.email ?? null;
  }
  if (!to) return;

  const locale = orderEmailLocale(null, tenant.defaultLocale);
  const storeName = tenant.name.trim() || "Your store";
  await tx.insert(notificationOutbox).values({
    tenantId: tenant.id,
    toEmail: to,
    replyTo: tenant.contactEmail,
    subject: orderEmailSubject(event, locale, storeName, order.orderNumber),
    template: "order_update",
    payload: {
      event, locale, storeName, orderNumber: order.orderNumber, orderId: order.id,
      trackingUrl: buildTenantUrl(tenant.slug, `/order/${order.statusToken}`),
    },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The `order_update` outbox template. Every interpolation is escaped. */
export function renderOrderUpdateEmail(payload: Record<string, unknown>): string {
  const locale: Locale = payload.locale === "ar" ? "ar" : "en";
  const event = (ORDER_EMAIL_EVENTS as readonly string[]).includes(String(payload.event)) ? (payload.event as OrderEmailEvent) : "placed";
  const store = String(payload.storeName ?? "");
  const n = Number(payload.orderNumber ?? 0);
  const url = String(payload.trackingUrl ?? "");
  const c = COPY[locale];
  const dir = locale === "ar" ? "rtl" : "ltr";
  const link = /^https?:\/\//.test(url)
    ? `<p style="margin:20px 0 0;"><a href="${escapeHtml(url)}" style="background:#1A0F0A;color:#FFFFFF;padding:10px 16px;border-radius:8px;text-decoration:none;">${escapeHtml(c.track)}</a></p>`
    : "";
  return `<!doctype html><html lang="${locale}" dir="${dir}"><body style="font-family:sans-serif;background:#FBF7F2;padding:24px;">
  <div dir="${dir}" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E9E0D6;border-radius:12px;padding:24px;">
    <h2 style="margin:0 0 12px;color:#1A0F0A;">${escapeHtml(store)}</h2>
    <p style="margin:0;color:#1A0F0A;font-size:15px;">${escapeHtml(fill(c.line[event], store, n))}</p>
    ${link}
    <p style="margin:24px 0 0;color:#6E6459;font-size:12px;">${escapeHtml(fill(c.footer, store, n))}</p>
  </div></body></html>`;
}
