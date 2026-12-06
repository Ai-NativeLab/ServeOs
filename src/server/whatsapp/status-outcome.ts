import { and, eq, gt, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notifications } from "@/server/notifications/schema";
import { notify } from "@/server/notifications/service";
import { whatsappStatusQueue, type WhatsappAccount } from "./schema";
import { isCredentialFailure, isDeploymentFailure, markNeedsReconnect } from "./account-health";

/**
 * THE RETRY SCHEDULE for order-status messages, sized for a drain that runs
 * every five minutes: exponential from one minute, capped at two hours, for 20
 * attempts — a little over 26 hours. Three attempts on a 30-second doubling
 * (what a daily cron needed) would be spent ten minutes into a Meta outage.
 * A day is the useful life of "your order is confirmed"; past that the message
 * is stale, which is why this horizon is a day and email's is five.
 */
export const STATUS_MAX_ATTEMPTS = 20;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_CAP_MS = 2 * 60 * 60 * 1000;

/** How long to wait after the `attempts`-th failure before trying again. */
export function statusRetryDelayMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.min(attempts, 30), BACKOFF_CAP_MS);
}

/** How soon to look again at a message held up by its number's credential. */
const CREDENTIAL_RETRY_MS = 15 * 60 * 1000;
/** …and how long such a message is kept waiting before it is given up on. */
const MAX_AGE_MS = 36 * 60 * 60 * 1000;

type FailedRow = { id: string; orderId: string; waId: string; attempts: number; createdAt: Date | string };

/** Returns claimed-but-unsent rows to the queue, claimable at once, with their
 *  attempts untouched. */
export async function releaseRows(tenantId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await withTenant(tenantId, (tx) => tx.update(whatsappStatusQueue)
    .set({ nextAttemptAt: new Date() })
    .where(inArray(whatsappStatusQueue.id, ids)));
}

const ANNOUNCED_RANK: Record<string, number> = { confirmed: 1, preparing: 1, ready: 2, out_for_delivery: 3 };

/**
 * Has the order moved on from what this message says? Checked when the message
 * is about to be sent, because minutes — or, after retries, hours — can pass
 * since it was queued. "Confirmed" for an order that was then cancelled is
 * wrong; "confirmed" for an order that is already ready is noise next to the
 * "ready" message queued behind it.
 */
export function isStale(orderStatus: string, event: string | null): boolean {
  if (orderStatus === "cancelled" || orderStatus === "rejected" || orderStatus === "completed") return true;
  if (!event) return false;
  const now = ANNOUNCED_RANK[orderStatus];
  const then = ANNOUNCED_RANK[event];
  return now !== undefined && then !== undefined && now > then;
}

/** A short, safe description of a send failure: never a token or a response
 *  body (providers do not put either in their messages). */
function describe(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/**
 * Records a failed send. Returns "deferred" when the message was not at fault
 * and keeps its attempts, "failed" otherwise.
 *
 *   • The number's credential failed → the NUMBER is flagged for reconnecting
 *     (which alerts the owner once) and the message waits, attempts untouched,
 *     until it is reconnected or the message is too old to matter.
 *   • The deployment has no encryption key → the message waits the same way,
 *     but no number is flagged and no owner is alerted: it is the operator's
 *     to fix, and it is logged for them.
 *   • Anything else → one attempt is spent and the error is stored. When the
 *     last attempt is spent the failure is audited, and the owner is alerted
 *     once per cause per day — not once per message, which during an outage
 *     would be a flood.
 */
export async function recordSendFailure(
  tenantId: string, row: FailedRow, account: WhatsappAccount, e: unknown,
): Promise<"failed" | "deferred"> {
  const deployment = isDeploymentFailure(e);
  const credential = isCredentialFailure(e);
  if (credential) await markNeedsReconnect(account, e);
  if (deployment) console.error("whatsapp status: WHATSAPP_TOKEN_ENCRYPTION_KEY is not configured; no message can be sent");

  const held = credential || deployment;
  const heldBecause = deployment
    ? "WhatsApp sending is not configured on this deployment"
    : `${account.displayPhoneNumber} needs reconnecting`;
  const expired = Date.now() - new Date(row.createdAt).getTime() > MAX_AGE_MS;
  if (held && !expired) {
    await withTenant(tenantId, (tx) => tx.update(whatsappStatusQueue)
      .set({ status: "queued", nextAttemptAt: new Date(Date.now() + CREDENTIAL_RETRY_MS), lastError: heldBecause })
      .where(eq(whatsappStatusQueue.id, row.id)));
    return "deferred";
  }

  const attempts = held ? STATUS_MAX_ATTEMPTS : row.attempts + 1;
  const cause = held ? heldBecause : describe(e);
  await withTenant(tenantId, async (tx) => {
    await tx.update(whatsappStatusQueue)
      .set({ status: "failed", attempts, lastError: cause, nextAttemptAt: new Date(Date.now() + statusRetryDelayMs(attempts)) })
      .where(eq(whatsappStatusQueue.id, row.id));
    if (attempts < STATUS_MAX_ATTEMPTS) return;

    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "whatsapp.status_failed",
        entityType: "order",
        entityId: row.orderId,
        summary: `Order status message to ${row.waId} could not be sent and will not be retried`,
        metadata: { error: cause, attempts },
        actorType: "system",
      },
      tx,
    );

    // Once per cause per day. The cause is the alert's entity id, so "already
    // told them about this today" is a lookup rather than a new table.
    const [told] = await tx.select({ id: notifications.id }).from(notifications)
      .where(and(
        eq(notifications.tenantId, tenantId),
        eq(notifications.entityType, "whatsapp_status_failure"),
        eq(notifications.entityId, cause),
        gt(notifications.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
      )).limit(1);
    if (told) return;
    await notify({ tenantId }, {
      type: "system_alert", severity: "warning",
      title: "WhatsApp order updates are not being delivered",
      body: `An order update could not be sent on WhatsApp after a day of retries and was dropped. Other updates may be affected. Last error: ${cause}`,
      entityType: "whatsapp_status_failure", entityId: cause,
      targets: [{ role: "owner" }], channels: ["in_app"],
    }, tx);
  });
  return "failed";
}
