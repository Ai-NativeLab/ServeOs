import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { publishTenantEvent } from "@/server/realtime/publish";
import { tenants } from "@/server/tenancy/schema";
import { paymentGatewayEvents } from "./schema";
import { loadTenantGateway } from "./config";
import { sweepExpiredOnlinePayments } from "./expiry";
import { settleUnknownRefunds } from "./refunds";
import { decide, finisher, verifyWithGateway, type Verification } from "./webhook";
import type { ParsedWebhook } from "./types";
import { WebhookPayloadError, WebhookSignatureError } from "./errors";

/**
 * The payments worker (#49), behind `/api/payments/worker`, every 15 minutes:
 *   1. confirms success callbacks the gateway could not be asked about when
 *      they arrived (`unverified` events) — #49 review;
 *   2. settles refunds whose outcome at the gateway was unknown, through the
 *      same inquiry (`settleUnknownRefunds`) — #49 review;
 *   3. expires unpaid online orders past their deadline and grace (`./expiry`).
 * Confirmation runs FIRST, so a payment that is confirmed now is applied
 * before its order could be expired.
 */

/** After this many unanswered inquiries (~1 hour) the owner is told once. */
export const VERIFY_ALERT_AFTER = 4;
/** After this long without an answer the event is flagged and the order may expire. */
export const VERIFY_GIVE_UP_MS = 72 * 3600_000;
const BATCH = 25;

export type PaymentsWorkerResult = { tenants: number; verified: number; stillUnverified: number; refundsSettled: number; refundsPending: number; expired: number };

export async function runPaymentsWorker(now = new Date()): Promise<PaymentsWorkerResult> {
  // `tenants` is the control table: readable without a tenant context.
  const all = await db.select({ id: tenants.id }).from(tenants);
  let verified = 0;
  let stillUnverified = 0;
  let refundsSettled = 0;
  let refundsPending = 0;
  for (const t of all) {
    const r = await retryUnverifiedPayments(t.id, now);
    verified += r.decided;
    stillUnverified += r.pending;
    const u = await settleUnknownRefunds(t.id, now);
    refundsSettled += u.settled;
    refundsPending += u.pending;
  }
  const { expired } = await sweepExpiredOnlinePayments(now);
  return { tenants: all.length, verified, stillUnverified, refundsSettled, refundsPending, expired };
}

type StoredPayload = { body?: unknown; hmac?: unknown };

/** Re-asks the gateway about each `unverified` success callback of one tenant and applies its answer. */
export async function retryUnverifiedPayments(tenantId: string, now = new Date()): Promise<{ decided: number; pending: number }> {
  const events = await withTenant(tenantId, (tx) => tx.select().from(paymentGatewayEvents)
    // Includes callbacks stored after a disconnect (signature not checkable
    // then): `parseWebhook` below verifies their signature with today's keys.
    .where(eq(paymentGatewayEvents.outcome, "unverified"))
    .orderBy(asc(paymentGatewayEvents.createdAt)).limit(BATCH));
  if (events.length === 0) return { decided: 0, pending: 0 };
  // Disconnected: nothing to ask with. The events stay `unverified` (and their
  // orders unexpired) until the owner reconnects or the give-up time passes.
  const conn = await loadTenantGateway(tenantId);

  let decided = 0;
  let pending = 0;
  for (const ev of events) {
    let badSignature = false;
    let parsed: ParsedWebhook | null = null;
    let verification: Verification = { outcome: "unreachable" };
    if (conn) {
      try {
        // The stored payload re-verifies with the tenant's HMAC secret: only a
        // callback that was genuinely signed is ever re-applied.
        const payload = ev.rawPayload as StoredPayload;
        parsed = conn.gateway.parseWebhook({ body: JSON.stringify(payload.body), query: new URLSearchParams({ hmac: String(payload.hmac ?? "") }) });
        verification = await verifyWithGateway(conn.gateway, parsed);
      } catch (e) {
        parsed = null;
        badSignature = e instanceof WebhookSignatureError || e instanceof WebhookPayloadError;
      }
    }
    const outcome = await withTenant(tenantId, async (tx) => {
      const [locked] = await tx.select().from(paymentGatewayEvents).where(eq(paymentGatewayEvents.id, ev.id)).for("update").limit(1);
      if (!locked || locked.outcome !== "unverified") return "skipped" as const;
      const tries = locked.verificationAttempts + 1;
      // Does not verify with the connected account's secret: never a payment of ours.
      if (badSignature) {
        await tx.update(paymentGatewayEvents).set({ outcome: "ignored", processedAt: now, verificationAttempts: tries }).where(eq(paymentGatewayEvents.id, ev.id));
        return "decided" as const;
      }
      await tx.update(paymentGatewayEvents).set({ verificationAttempts: sql`${paymentGatewayEvents.verificationAttempts} + 1` }).where(eq(paymentGatewayEvents.id, ev.id));
      if (conn && parsed && verification.outcome !== "unreachable") {
        const r = await decide(tx, tenantId, conn.config, parsed, verification, finisher(tx, ev.id));
        return r.outcome === "applied" ? ("applied" as const) : ("decided" as const);
      }
      const giveUp = now.getTime() - locked.createdAt.getTime() >= VERIFY_GIVE_UP_MS;
      if (giveUp || tries === VERIFY_ALERT_AFTER) {
        await recordAuditEvent(
          { tenantId, branchId: null, actorUserId: null, fingerprint: emptyFingerprint() },
          {
            action: giveUp ? "payment.gateway_flagged" : "payment.gateway_unverified",
            entityType: locked.orderId ? "order" : "payment_gateway_event", entityId: locked.orderId ?? locked.id,
            summary: giveUp ? "Online payment could not be confirmed with the gateway in 72 hours (verification_failed)" : "Online payment not yet confirmed with the gateway after repeated tries",
            metadata: { code: giveUp ? "verification_failed" : "unverified", eventId: locked.id, processorTxnId: locked.processorTxnId, tries },
            actorType: "system",
          },
          tx,
        );
        await notify({ tenantId }, {
          type: "system_alert", severity: giveUp ? "critical" : "warning",
          title: "Online payment awaiting confirmation",
          body: giveUp
            ? "A customer's online payment could not be confirmed with Paymob for 72 hours. The order was not marked paid and may now expire. Check the transaction in your Paymob dashboard."
            : "Paymob reported a successful payment, but ServeOS could not confirm it with Paymob yet. The order is held (not expired) and ServeOS keeps checking. If this persists, check your Paymob connection.",
          entityType: locked.orderId ? "order" : "payment_gateway_event", entityId: locked.orderId ?? undefined,
          targets: [{ role: "owner" }], channels: ["in_app"],
        }, tx);
        if (giveUp) {
          await tx.update(paymentGatewayEvents).set({ outcome: "flagged:verification_failed", processedAt: now }).where(eq(paymentGatewayEvents.id, ev.id));
          return "decided" as const;
        }
      }
      return "pending" as const;
    });
    if (outcome === "applied" || outcome === "decided") decided++;
    if (outcome === "pending") pending++;
    if (outcome === "applied" && ev.orderId) await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [ev.orderId] });
  }
  return { decided, pending };
}
