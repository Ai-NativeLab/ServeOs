import { sql, and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { hasFeature } from "@/server/entitlements";
import { whatsappStatusQueue, whatsappConversations, whatsappMessages, type WhatsappStatusQueueRow } from "./schema";
import { resolveAccountForTenant } from "./routing";
import { findApprovedTemplate } from "./templates";
import type { OutboundMessage, WhatsAppProvider } from "./provider";

export const STATUS_MAX_ATTEMPTS = 3;
/** How long a claim holds a row. A row neither sent nor failed within it
 *  (worker crash) becomes claimable again. */
const STALL_RECLAIM_MS = 5 * 60 * 1000;
/** A worker stops SENDING a claimed batch this long before its lease runs out,
 *  so a slow pass can never still be mid-send on a row that a second pass is
 *  now entitled to claim. Must exceed the provider's request timeout. */
const LEASE_MARGIN_MS = 60 * 1000;
/** One pass stops claiming new work after this long — comfortably inside the
 *  route's `maxDuration` — and leaves the rest for the next tick. */
const DEFAULT_BUDGET_MS = 200 * 1000;
const BACKOFF_BASE_MS = 30 * 1000;
/** Meta's customer-service window: replies within 24h of the customer's last
 *  inbound message are free-form and free of charge. Outside it only a
 *  pre-approved utility template may be sent. */
const FREE_WINDOW_MS = 24 * 60 * 60 * 1000;

type Sender = Pick<WhatsAppProvider, "send">;
type Claimed = Pick<WhatsappStatusQueueRow, "id" | "tenantId" | "orderId" | "waId" | "body" | "event" | "status" | "attempts" | "wamid">;

/**
 * Drains the order-status queue — same discipline as the email outbox worker:
 * iterate tenants (the queue is FORCE RLS), claim with FOR UPDATE SKIP LOCKED
 * plus a stall deadline, back off exponentially, give up after the budget.
 *
 * SAFE TO RUN CONCURRENTLY, which matters now that it is driven every five
 * minutes by a workflow, on demand by an operator, and possibly by both at
 * once: the claim is a single UPDATE over rows selected FOR UPDATE SKIP LOCKED,
 * so two passes never hold the same row, and a pass refuses to send a row whose
 * lease is nearly spent (`LEASE_MARGIN_MS`). A crash between Meta accepting a
 * message and the row recording it re-sends once after the lease — the Cloud
 * API has no idempotency key to prevent that.
 *
 * Per message, in order: no connected number → `account_unlinked`; plan
 * without WhatsApp → `feature_unavailable`; inside the 24h window → free text;
 * outside it → the approved utility template for that status, or
 * `template_required` when the account has none Meta currently allows.
 */
export async function drainWhatsappStatus(
  provider: Sender,
  opts: { limitPerTenant?: number; budgetMs?: number } = {},
): Promise<{ sent: number; skipped: number; failed: number }> {
  const limit = opts.limitPerTenant ?? 20;
  const startedAt = Date.now();
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  const skip = async (tenantId: string, rowId: string, skipReason: string) => {
    await withTenant(tenantId, (tx) => tx.update(whatsappStatusQueue)
      .set({ status: "skipped", skipReason })
      .where(eq(whatsappStatusQueue.id, rowId)));
    skipped++;
  };

  const allTenants = await db.select({ id: tenants.id, name: tenants.name }).from(tenants);
  for (const t of allTenants) {
    if (Date.now() - startedAt > budgetMs) break;

    const claimedAt = Date.now();
    const claimed = await withTenant(t.id, async (tx) => {
      const { rows } = await tx.execute<Claimed>(sql`
        UPDATE whatsapp_status_queue SET status = 'queued',
               next_attempt_at = now() + make_interval(secs => ${STALL_RECLAIM_MS / 1000})
        WHERE id IN (
          SELECT id FROM whatsapp_status_queue
          WHERE status IN ('queued', 'failed')
            AND next_attempt_at <= now()
            AND attempts < ${STATUS_MAX_ATTEMPTS}
          ORDER BY next_attempt_at
          FOR UPDATE SKIP LOCKED
          LIMIT ${limit}
        )
        RETURNING id, tenant_id AS "tenantId", order_id AS "orderId", wa_id AS "waId",
                  body, event, status, attempts, wamid
      `);
      return rows;
    });

    if (claimed.length === 0) continue;

    const account = await resolveAccountForTenant(t.id);
    // A tenant with no plan row has no entitlement to anything.
    const entitled = account ? await hasFeature(t.id, "whatsapp").catch(() => false) : false;

    for (const row of claimed) {
      // Out of lease: leave the row claimed-but-untouched. Its stall deadline
      // returns it to the queue, and whichever pass claims it next sends it.
      if (Date.now() - claimedAt > STALL_RECLAIM_MS - LEASE_MARGIN_MS) break;

      if (!account) { await skip(t.id, row.id, "account_unlinked"); continue; }
      if (!entitled) { await skip(t.id, row.id, "feature_unavailable"); continue; }

      // The free-window check: the conversation's last inbound stamp. A web or
      // POS customer who never messaged this number has no conversation at all.
      const [conv] = await withTenant(t.id, (tx) => tx.select().from(whatsappConversations)
        .where(and(eq(whatsappConversations.tenantId, t.id), eq(whatsappConversations.waId, row.waId)))
        .limit(1));
      const windowOpen = Boolean(conv?.lastInboundAt
        && Date.now() - conv.lastInboundAt.getTime() < FREE_WINDOW_MS);

      let message: OutboundMessage;
      let templateName: string | null = null;
      if (windowOpen) {
        message = { kind: "text", body: row.body };
      } else {
        const template = await findApprovedTemplate(t.id, account.id, row.event);
        if (!template) { await skip(t.id, row.id, "template_required"); continue; }
        const [order] = await withTenant(t.id, (tx) => tx.select({ orderNumber: orders.orderNumber })
          .from(orders).where(eq(orders.id, row.orderId)).limit(1));
        if (!order) { await skip(t.id, row.id, "order_missing"); continue; }
        templateName = template.name;
        // The body contract in templates.ts: {{1}} order number, {{2}} store name.
        // Meta rejects a parameter with newlines, tabs or runs of spaces, so a
        // store name is flattened rather than allowed to fail every attempt.
        const storeName = t.name.replace(/\s+/g, " ").trim() || "our store";
        message = {
          kind: "template", name: template.name, language: template.language,
          bodyParams: [String(order.orderNumber), storeName],
        };
      }

      try {
        const wamid = row.wamid ?? await provider.send(account, row.waId, message);

        await withTenant(t.id, async (tx) => {
          await tx.update(whatsappStatusQueue)
            .set({ status: "sent", wamid, sentAt: new Date(), templateName })
            .where(eq(whatsappStatusQueue.id, row.id));
          await tx.insert(whatsappMessages).values({
            tenantId: t.id, waId: row.waId, direction: "outbound",
            providerMessageId: wamid,
            payload: { body: row.body, kind: "order_status", ...(templateName ? { template: templateName } : {}) },
          }).onConflictDoNothing({ target: whatsappMessages.providerMessageId });
          await recordAuditEvent(
            { tenantId: t.id, actorUserId: null, fingerprint: emptyFingerprint() },
            {
              action: "whatsapp.status_sent",
              entityType: "order",
              entityId: row.orderId,
              summary: `Order status message sent to ${row.waId}`,
              metadata: { wamid, body: row.body, ...(templateName ? { template: templateName } : {}) },
              actorType: "system",
            },
            tx,
          );
        });
        sent++;
      } catch (e) {
        const attempts = row.attempts + 1;
        await withTenant(t.id, (tx) => tx.update(whatsappStatusQueue)
          .set({
            status: "failed",
            attempts,
            nextAttemptAt: new Date(Date.now() + 2 ** attempts * BACKOFF_BASE_MS),
          })
          .where(eq(whatsappStatusQueue.id, row.id)));
        void e;
        failed++;
      }
    }
  }

  return { sent, skipped, failed };
}
