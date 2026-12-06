import { and, eq } from "drizzle-orm";
import type { db } from "@/db/client";
import { toWhatsappId } from "@/lib/phone";
import { whatsappAccounts, whatsappStatusQueue } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The transitions worth announcing, and nothing else — preparing is kitchen
 *  detail, cancelled/rejected get no cheery proactive ping in v1. */
const STATUS_COPY: Record<string, (orderNumber: number) => string> = {
  confirmed: (n) => `Order #${n} is confirmed — we're on it! 👨‍🍳`,
  ready: (n) => `Order #${n} is ready for pickup. See you soon!`,
  out_for_delivery: (n) => `Order #${n} is on its way to you. 🛵`,
};

export type AnnouncedStatus = "confirmed" | "ready" | "out_for_delivery";

/**
 * Who to message for an order, as a WhatsApp id — or null for nobody.
 *
 * A WhatsApp-origin order's phone IS the Meta-verified wa_id it was placed
 * from (`+<wa_id>`), so it is used as-is: it may be a foreign number the
 * country rule would reject. Web and POS phones are typed by a person, so they
 * go through the tenant's country rule, which also drops the POS walk-in
 * sentinel.
 */
function recipientWaId(order: { channel: string; customerPhone: string }, country: string): string | null {
  if (order.channel === "whatsapp") {
    const digits = order.customerPhone.replace(/^\+/, "");
    return /^\d{6,15}$/.test(digits) ? digits : null;
  }
  return toWhatsappId(order.customerPhone, country);
}

/**
 * Enqueues a proactive status message for an order, ON THE CALLER'S TX — the
 * row commits atomically with the status change it announces. Never sends: the
 * scheduled worker owns delivery, the 24h-window check and the retry policy.
 *
 * Any channel qualifies (#218): web, POS and WhatsApp orders alike, as long as
 *   • the status is one worth announcing,
 *   • the customer's phone resolves to a WhatsApp id, and
 *   • THIS tenant has a connected (active) number to send from.
 * The last rule is checked here, not only in the worker, so a tenant that never
 * connected WhatsApp accumulates no queue rows and its customers are never
 * candidates for a message at all. There is no per-customer opt-out to consult:
 * the schema has no consent flag (see `orders.customerEmail`), and these are
 * transactional updates about the customer's own order, never marketing.
 */
export async function enqueueStatusUpdate(
  tx: Tx,
  order: { id: string; tenantId: string; channel: string; customerPhone: string; orderNumber: number },
  toStatus: string,
  opts: { country: string },
): Promise<void> {
  const copy = STATUS_COPY[toStatus];
  if (!copy) return;

  const waId = recipientWaId(order, opts.country);
  if (!waId) return;

  // whatsapp_accounts is control-plane (no RLS), so the tenant filter is the
  // only thing scoping this read — keep it explicit.
  const [account] = await tx.select({ id: whatsappAccounts.id }).from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, order.tenantId), eq(whatsappAccounts.status, "active")))
    .limit(1);
  if (!account) return;

  await tx.insert(whatsappStatusQueue).values({
    tenantId: order.tenantId,
    orderId: order.id,
    waId,
    body: copy(order.orderNumber),
    event: toStatus,
  });
}
