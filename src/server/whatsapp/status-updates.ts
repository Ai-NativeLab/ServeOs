import { and, eq } from "drizzle-orm";
import type { db } from "@/db/client";
import { toWhatsappId } from "@/lib/phone";
import { whatsappAccounts, whatsappStatusQueue } from "./schema";
import { isOptedOut } from "./opt-out";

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
 * An order qualifies (#218) only when ALL of these hold:
 *   • the status is one worth announcing;
 *   • the customer OPTED IN for this order — the storefront's checkbox, or the
 *     order was placed inside a WhatsApp chat. A POS sale never qualifies: the
 *     till captures neither a customer phone nor consent;
 *   • the customer has not told this store to stop (`whatsapp_opt_outs`);
 *   • the customer's phone resolves to a WhatsApp id; and
 *   • THIS tenant has a connected (active) number to send from.
 * All of it is checked here, not only in the worker, so an order that does not
 * qualify leaves no queue row and its customer is never a candidate at all.
 */
export async function enqueueStatusUpdate(
  tx: Tx,
  order: { id: string; tenantId: string; channel: string; customerPhone: string; orderNumber: number; whatsappOptIn: boolean },
  toStatus: string,
  opts: { country: string },
): Promise<void> {
  const copy = STATUS_COPY[toStatus];
  if (!copy) return;

  // A chat order is opted in by being one — which also covers chat orders
  // placed before the column existed.
  if (order.channel === "pos") return;
  if (!order.whatsappOptIn && order.channel !== "whatsapp") return;

  const waId = recipientWaId(order, opts.country);
  if (!waId) return;
  if (await isOptedOut(tx, order.tenantId, waId)) return;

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
