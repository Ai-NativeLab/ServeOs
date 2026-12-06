import { sql, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { orders } from "@/server/ordering/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { hasFeature } from "@/server/entitlements";
import { whatsappStatusQueue, whatsappMessages, type WhatsappStatusQueueRow } from "./schema";
import { findApprovedTemplate } from "./templates";
import { activeAccounts, chooseSender } from "./sender";
import { isOptedOut } from "./opt-out";
import { STATUS_MAX_ATTEMPTS, isStale, recordSendFailure, releaseRows } from "./status-outcome";
import type { OutboundMessage, WhatsAppProvider } from "./provider";

export { STATUS_MAX_ATTEMPTS, statusRetryDelayMs } from "./status-outcome";

/** How long a claim holds a row. A row neither sent nor failed within it
 *  (worker crash) becomes claimable again. */
const STALL_RECLAIM_MS = 5 * 60 * 1000;
/** A worker stops SENDING a claimed batch this long before its lease runs out,
 *  so a slow pass can never still be mid-send on a row that a second pass is
 *  now entitled to claim. Must exceed the provider's request timeout. */
const LEASE_MARGIN_MS = 60 * 1000;
/** One pass stops sending after this long — comfortably inside the route's
 *  `maxDuration` — and hands the rest back for the next tick. */
const DEFAULT_BUDGET_MS = 200 * 1000;

type Sender = Pick<WhatsAppProvider, "send">;
type Claimed = Pick<WhatsappStatusQueueRow, "id" | "tenantId" | "orderId" | "waId" | "body" | "event" | "status" | "attempts" | "wamid" | "createdAt">;

/**
 * Drains the order-status queue — same discipline as the email outbox worker:
 * iterate tenants (the queue is FORCE RLS), claim with FOR UPDATE SKIP LOCKED
 * plus a stall deadline, back off, give up after the retry horizon.
 *
 * SAFE TO RUN CONCURRENTLY, which matters now that it is driven every five
 * minutes by a workflow, on demand by an operator, and possibly by both at
 * once: the claim is a single UPDATE over rows selected FOR UPDATE SKIP LOCKED,
 * so two passes never hold the same row, and a pass refuses to send a row whose
 * lease is nearly spent (`LEASE_MARGIN_MS`). A crash between Meta accepting a
 * message and the row recording it re-sends once after the lease — the Cloud
 * API has no idempotency key to prevent that.
 *
 * Per message, in order — each a recorded skip reason, never a silent drop:
 *   no connected number → `account_unlinked`; plan without WhatsApp →
 *   `feature_unavailable`; the customer said stop → `opted_out`; the order has
 *   moved on or was cancelled → `stale`. Then: inside the 24h window → free
 *   text from the number the customer messaged; outside it → the approved
 *   utility template from the store's default number, or `template_required`.
 * A failed send is retried on `statusRetryDelayMs`; see `recordSendFailure`
 * for what happens when the number's credential, not the message, is at fault.
 */
export async function drainWhatsappStatus(
  provider: Sender,
  opts: {
    limitPerTenant?: number;
    budgetMs?: number;
    /** The plan check, injectable so its failure can be exercised. */
    isEntitled?: (tenantId: string) => Promise<boolean>;
  } = {},
): Promise<{ sent: number; skipped: number; failed: number }> {
  const limit = opts.limitPerTenant ?? 20;
  const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
  const isEntitled = opts.isEntitled ?? ((tenantId: string) => hasFeature(tenantId, "whatsapp"));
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
    if (Date.now() > deadline) break;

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
                  body, event, status, attempts, wamid, created_at AS "createdAt"
      `);
      return rows;
    });

    if (claimed.length === 0) continue;

    const accounts = await activeAccounts(t.id);
    let entitled = false;
    if (accounts.length > 0) {
      try {
        entitled = await isEntitled(t.id);
      } catch (e) {
        // "Could not ask" is not "not entitled". Skipping here would be
        // permanent, so the batch goes back untouched for the next run.
        console.error("whatsapp status: entitlement check failed; leaving the batch for the next run", e instanceof Error ? e.message : e);
        await releaseRows(t.id, claimed.map((r) => r.id));
        continue;
      }
    }

    for (let i = 0; i < claimed.length; i++) {
      const row = claimed[i];
      // The deadline is checked before EVERY send, so a pass cannot run past
      // the function's maximum duration; what is left is claimable at once.
      if (Date.now() > deadline) { await releaseRows(t.id, claimed.slice(i).map((r) => r.id)); break; }
      // Out of lease: leave the row claimed-but-untouched. Its stall deadline
      // returns it to the queue, and whichever pass claims it next sends it.
      if (Date.now() - claimedAt > STALL_RECLAIM_MS - LEASE_MARGIN_MS) break;

      // Which number sends, and whether the customer's 24h window is open on it.
      const sender = await chooseSender(t.id, row.waId, accounts);
      if (!sender) { await skip(t.id, row.id, "account_unlinked"); continue; }
      if (!entitled) { await skip(t.id, row.id, "feature_unavailable"); continue; }
      const { account } = sender;

      // Re-checked at send time: both can change after the row was queued.
      const [order] = await withTenant(t.id, async (tx) => {
        if (await isOptedOut(tx, t.id, row.waId)) return [{ optedOut: true as const }];
        return tx.select({ orderNumber: orders.orderNumber, status: orders.status })
          .from(orders).where(eq(orders.id, row.orderId)).limit(1);
      });
      if (!order) { await skip(t.id, row.id, "order_missing"); continue; }
      if ("optedOut" in order) { await skip(t.id, row.id, "opted_out"); continue; }
      if (isStale(order.status, row.event)) { await skip(t.id, row.id, "stale"); continue; }

      let message: OutboundMessage;
      let templateName: string | null = null;
      if (sender.windowOpen) {
        message = { kind: "text", body: row.body };
      } else {
        const template = await findApprovedTemplate(t.id, account.id, row.event);
        if (!template) { await skip(t.id, row.id, "template_required"); continue; }
        templateName = template.name;
        // The body contract in templates.ts: {{1}} order number, {{2}} store
        // name. Meta rejects a parameter with newlines, tabs or runs of
        // spaces, so a store name is flattened rather than allowed to fail
        // every attempt.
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
        if ((await recordSendFailure(t.id, row, account, e)) === "failed") failed++;
      }
    }
  }

  return { sent, skipped, failed };
}
