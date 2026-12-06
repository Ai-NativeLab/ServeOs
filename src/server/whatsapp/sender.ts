import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { hasFeature } from "@/server/entitlements";
import { whatsappAccounts, whatsappConversations, type WhatsappAccount } from "./schema";

/** Meta's customer-service window: replies within 24h of the customer's last
 *  inbound message are free-form and free of charge. Outside it only a
 *  pre-approved utility template may be sent. */
export const FREE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The tenant's ACTIVE numbers, oldest first. Control-plane read. */
export async function activeAccounts(tenantId: string): Promise<WhatsappAccount[]> {
  return db.select().from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active")))
    .orderBy(whatsappAccounts.linkedAt, whatsappAccounts.id);
}

/** The number PROACTIVE messages leave from: the one the store chose, or — with
 *  none chosen — its oldest active number. */
export function defaultAccountOf(accounts: WhatsappAccount[]): WhatsappAccount | null {
  return accounts.find((a) => a.isDefault) ?? accounts[0] ?? null;
}

/**
 * Which of the store's numbers a status message to `waId` leaves from.
 *
 *   • The customer messaged one of the store's numbers in the last 24 hours:
 *     that number, as a free-form reply (`windowOpen`). A reply must come from
 *     the number they wrote to — WhatsApp's window belongs to that pair, and
 *     an answer from a different number would be a stranger. With several open
 *     windows, the most recent.
 *   • Otherwise: the store's default number, which can only send a template.
 *
 * A conversation recorded before numbers were tracked (`accountId` null)
 * counts as the default number's. Null when the store has no active number.
 */
export async function chooseSender(
  tenantId: string, waId: string, accounts: WhatsappAccount[], now = Date.now(),
): Promise<{ account: WhatsappAccount; windowOpen: boolean } | null> {
  const fallback = defaultAccountOf(accounts);
  if (!fallback) return null;

  const conversations = await withTenant(tenantId, (tx) => tx.select({
    accountId: whatsappConversations.accountId, lastInboundAt: whatsappConversations.lastInboundAt,
  }).from(whatsappConversations)
    .where(and(eq(whatsappConversations.tenantId, tenantId), eq(whatsappConversations.waId, waId))));

  const open = conversations
    .filter((c) => c.lastInboundAt && now - c.lastInboundAt.getTime() < FREE_WINDOW_MS)
    .sort((a, b) => b.lastInboundAt!.getTime() - a.lastInboundAt!.getTime());
  for (const c of open) {
    const account = c.accountId ? accounts.find((a) => a.id === c.accountId) : fallback;
    if (account) return { account, windowOpen: true };
  }
  return { account: fallback, windowOpen: false };
}

/**
 * Does this store send order updates on WhatsApp at all — a connected number
 * on a plan that includes WhatsApp? It is what decides whether checkout shows
 * the opt-in box: asking for consent to messages that could never be sent
 * would be noise. Never throws: a store with no plan simply does not.
 */
export async function offersOrderUpdates(tenantId: string): Promise<boolean> {
  if ((await activeAccounts(tenantId)).length === 0) return false;
  return hasFeature(tenantId, "whatsapp").catch(() => false);
}
