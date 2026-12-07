import { createHash } from "node:crypto";
import { and, count, eq, gt } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { db } from "@/db/client";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { publishTenantEvent } from "@/server/realtime/publish";
import { orders, type Order } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { paymentAttempts, paymentGatewayEvents, type PaymentAttempt, type PaymentGatewayConfig } from "./schema";
import { loadTenantGateway, resolveGatewayTenant } from "./config";
import { peekWebhookAccount } from "./registry";
import { toMinorUnits } from "./minor-units";
import { WebhookPayloadError, WebhookSignatureError } from "./errors";
import type { GatewayProvider, ParsedWebhook, RawWebhook } from "./types";

/**
 * The ONLY path that marks an online order paid (addendum §A6). In order:
 * shape → tenant from the claimed account → signature with THAT tenant's
 * secret → dedupe on the stored event → apply under the order's row lock.
 *
 * WHAT THIS NEVER DOES: trust a field before the signature verified; resolve
 * an order by `merchant_order_id` (outside Paymob's signed string — the
 * gateway order id inside it is used instead); accept a payment whose amount,
 * currency, order state or mode disagrees with ours. Those are recorded and
 * flagged for the owner, never silently applied and never silently dropped.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const MAX_WEBHOOK_BYTES = 64 * 1024;
/** Invalid-signature rows kept per tenant per hour — evidence without a flood vector. */
export const INVALID_EVENTS_PER_HOUR = 50;

export type FlagCode =
  | "amount_mismatch" | "paid_after_cancel" | "duplicate_payment" | "test_payment_on_live"
  | "authorized_not_captured" | "unknown_order";

export type WebhookResult =
  | { http: 200; outcome: "applied" | "duplicate" | "ignored" | "failed_attempt" | `flagged:${FlagCode}`; orderId?: string }
  | { http: 400; outcome: "malformed" }
  | { http: 401; outcome: "bad_signature" };

const HMAC_RE = /^[0-9a-fA-F]{128}$/;

export async function ingestGatewayWebhook(provider: GatewayProvider, raw: RawWebhook): Promise<WebhookResult> {
  if (raw.body.length > MAX_WEBHOOK_BYTES) return { http: 400, outcome: "malformed" };
  // Shape only, no database: junk costs nothing beyond parsing.
  let claimed: { merchantAccountId: string };
  try {
    claimed = peekWebhookAccount(provider, raw.body);
  } catch {
    return { http: 400, outcome: "malformed" };
  }
  if (!HMAC_RE.test(raw.query.get("hmac") ?? "")) return { http: 400, outcome: "malformed" };

  const tenantId = await resolveGatewayTenant(provider, claimed.merchantAccountId);
  // Unknown account: nothing to verify with, nothing to store. 200 so a
  // misconfigured sender does not retry forever against us.
  if (!tenantId) return { http: 200, outcome: "ignored" };
  const conn = await loadTenantGateway(tenantId);
  if (!conn) return { http: 200, outcome: "ignored" };

  let parsed: ParsedWebhook;
  try {
    parsed = conn.gateway.parseWebhook(raw);
  } catch (e) {
    if (e instanceof WebhookSignatureError) {
      await storeInvalid(tenantId, provider, raw);
      return { http: 401, outcome: "bad_signature" };
    }
    if (e instanceof WebhookPayloadError) return { http: 400, outcome: "malformed" };
    throw e;
  }

  const result = await withTenant(tenantId, (tx) => apply(tx, tenantId, conn.config, parsed, raw));
  if (result.outcome === "applied" && result.orderId) {
    // Post-commit, like every other order change: the dashboard and the
    // shopper's order page refetch on this.
    await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [result.orderId] });
  }
  return result;
}

function rawPayload(raw: RawWebhook): Record<string, unknown> {
  let body: unknown = null;
  try { body = JSON.parse(raw.body); } catch { body = raw.body.slice(0, 2000); }
  return { body, hmac: raw.query.get("hmac") };
}

async function storeInvalid(tenantId: string, provider: string, raw: RawWebhook): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [{ n }] = await tx.select({ n: count() }).from(paymentGatewayEvents)
      .where(and(eq(paymentGatewayEvents.signatureValid, false), gt(paymentGatewayEvents.createdAt, new Date(Date.now() - 3600_000))));
    if (Number(n) >= INVALID_EVENTS_PER_HOUR) return;
    const digest = createHash("sha256").update(raw.body).update("\u0000").update(raw.query.get("hmac") ?? "").digest("hex");
    await tx.insert(paymentGatewayEvents).values({
      tenantId, provider, eventKey: `invalid:${digest}`, kind: "invalid", signatureValid: false,
      outcome: "ignored", rawPayload: rawPayload(raw), processedAt: new Date(),
    }).onConflictDoNothing();
  });
}

const FLAG_TEXT: Record<FlagCode, string> = {
  amount_mismatch: "Paymob reported a payment whose amount or currency does not match the order. The order was NOT marked paid. Check the payment in Paymob before doing anything else.",
  paid_after_cancel: "A customer paid online for an order that had already been cancelled (for example, after its payment time ran out). The order was not revived. Refund the payment in Paymob or contact the customer.",
  duplicate_payment: "A second successful online payment arrived for an order that was already paid. Only the first was recorded. Refund the duplicate in Paymob.",
  test_payment_on_live: "A TEST-mode payment arrived while your Paymob connection is set to live. The order was not marked paid.",
  authorized_not_captured: "Paymob reported an authorization (not a captured payment). The order was not marked paid. Your Paymob integration may be set to authorize-only.",
  unknown_order: "Paymob reported a payment ServeOS cannot match to any order. Check it in Paymob.",
};

async function apply(tx: Tx, tenantId: string, config: PaymentGatewayConfig, p: ParsedWebhook, raw: RawWebhook): Promise<WebhookResult> {
  const provider = config.provider;
  // 1. Idempotency: the stored event IS the dedupe. A concurrent duplicate
  //    blocks on the unique index until this transaction ends, then no-ops.
  const [event] = await tx.insert(paymentGatewayEvents).values({
    tenantId, provider, eventKey: p.eventKey, processorTxnId: p.processorTxnId, gatewayOrderId: p.gatewayOrderId,
    kind: p.kind, signatureValid: true, rawPayload: rawPayload(raw),
  }).onConflictDoNothing().returning({ id: paymentGatewayEvents.id });
  if (!event) return { http: 200, outcome: "duplicate" };

  const finish = async (outcome: Exclude<WebhookResult, { http: 400 | 401 }>["outcome"], orderId?: string): Promise<WebhookResult> => {
    await tx.update(paymentGatewayEvents).set({ outcome, orderId: orderId ?? null, processedAt: new Date() }).where(eq(paymentGatewayEvents.id, event.id));
    return { http: 200, outcome, ...(orderId ? { orderId } : {}) };
  };

  // 2. Refund/void re-sends and child transactions are evidence only: refunds
  //    are recorded from the refund API's own answer (addendum §A7).
  if (p.kind !== "payment") return finish("ignored");

  // 3. The order, by the HMAC-covered gateway order id.
  const [attempt] = await tx.select().from(paymentAttempts)
    .where(and(eq(paymentAttempts.provider, provider), eq(paymentAttempts.gatewayOrderId, p.gatewayOrderId))).limit(1);
  if (!attempt) {
    if (p.status !== "succeeded") return finish("ignored");
    return flag(tx, tenantId, null, null, p, "unknown_order", finish);
  }
  const [order] = await tx.select().from(orders).where(eq(orders.id, attempt.orderId)).for("update").limit(1);
  if (!order) return flag(tx, tenantId, null, attempt, p, "unknown_order", finish);

  if (p.status === "pending") return finish("ignored", order.id);
  if (p.status === "failed") {
    // Out-of-order safe: a decline never undoes a recorded success.
    await tx.update(paymentAttempts).set({ status: "failed", failureReason: "declined", updatedAt: new Date() })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
    return finish("failed_attempt", order.id);
  }
  if (p.status === "authorized") return flag(tx, tenantId, order, attempt, p, "authorized_not_captured", finish);

  // 4. A captured payment. Every check before money is recorded.
  // #49 review: a not-live (test) payment pays only an attempt created in test
  // mode — i.e. the owner's preview — and never on a live connection.
  if (!p.isLive && (config.mode === "live" || attempt.mode !== "test")) return flag(tx, tenantId, order, attempt, p, "test_payment_on_live", finish);
  if (p.amountMinor !== attempt.amountMinor || p.currency !== attempt.currency || attempt.amountMinor !== toMinorUnits(order.total)) {
    return flag(tx, tenantId, order, attempt, p, "amount_mismatch", finish);
  }
  if (order.status === "cancelled" || order.status === "rejected") return flag(tx, tenantId, order, attempt, p, "paid_after_cancel", finish);
  if (order.paymentStatus !== "unpaid") {
    const [same] = await tx.select({ id: orderPayments.id }).from(orderPayments)
      .where(and(eq(orderPayments.gatewayProvider, provider), eq(orderPayments.processorTxnId, p.processorTxnId))).limit(1);
    if (same) return finish("duplicate", order.id);
    return flag(tx, tenantId, order, attempt, p, "duplicate_payment", finish);
  }

  // A transaction id already recorded (on any order) is never a second tender.
  const [seen] = await tx.select({ orderId: orderPayments.orderId }).from(orderPayments)
    .where(and(eq(orderPayments.gatewayProvider, provider), eq(orderPayments.processorTxnId, p.processorTxnId))).limit(1);
  if (seen) return seen.orderId === order.id ? finish("duplicate", order.id) : flag(tx, tenantId, order, attempt, p, "duplicate_payment", finish);

  // 5. Paid: tender + order + attempt + audit, one transaction.
  await tx.insert(orderPayments).values({
    tenantId, orderId: order.id,
    method: order.paymentMethod === "wallet" ? "wallet" : "card",
    amount: order.total,
    takenByUserId: null,
    clientPaymentId: `gateway:${provider}:${p.processorTxnId}`,
    gatewayProvider: provider,
    processorTxnId: p.processorTxnId,
    status: "captured",
    processorMeta: {
      gatewayOrderId: p.gatewayOrderId, integrationId: p.integrationId, isLive: p.isLive,
      sourceType: p.meta.sourceType, sourceSubType: p.meta.sourceSubType, last4: p.meta.last4,
      // Stored raw and uninterpreted: Paymob does not document its meaning (addendum §A9.9).
      merchantCommissionRaw: p.meta.merchantCommissionMinor,
      attemptId: attempt.id,
    },
  });
  const [updated] = await tx.update(orders).set({ paymentStatus: "paid", updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.paymentStatus, "unpaid"))).returning();
  if (!updated) throw new Error("order payment state moved under its own row lock");
  await tx.update(paymentAttempts).set({ status: "succeeded", processorTxnId: p.processorTxnId, updatedAt: new Date() })
    .where(eq(paymentAttempts.id, attempt.id));
  await recordAuditEvent(
    { tenantId, branchId: order.branchId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "payment.gateway_captured", entityType: "order", entityId: order.id,
      summary: `Online payment confirmed by ${provider} for order #${order.orderNumber}`,
      metadata: { provider, processorTxnId: p.processorTxnId, gatewayOrderId: p.gatewayOrderId, amount: order.total, currency: p.currency, method: order.paymentMethod, isLive: p.isLive, attemptId: attempt.id },
      actorType: "system",
    },
    tx,
  );
  return finish("applied", order.id);
}

async function flag(
  tx: Tx, tenantId: string, order: Order | null, attempt: PaymentAttempt | null, p: ParsedWebhook, code: FlagCode,
  finish: (o: `flagged:${FlagCode}`, orderId?: string) => Promise<WebhookResult>,
): Promise<WebhookResult> {
  await recordAuditEvent(
    { tenantId, branchId: order?.branchId ?? null, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "payment.gateway_flagged", entityType: order ? "order" : "payment_gateway_event", entityId: order?.id ?? p.eventKey,
      summary: `Online payment flagged (${code})${order ? ` for order #${order.orderNumber}` : ""}`,
      metadata: {
        code, processorTxnId: p.processorTxnId, gatewayOrderId: p.gatewayOrderId,
        reportedAmountMinor: p.amountMinor, reportedCurrency: p.currency, isLive: p.isLive,
        expectedAmountMinor: attempt?.amountMinor ?? null, expectedCurrency: attempt?.currency ?? null,
        orderTotal: order?.total ?? null, orderStatus: order?.status ?? null, orderPaymentStatus: order?.paymentStatus ?? null,
      },
      actorType: "system",
    },
    tx,
  );
  await notify({ tenantId }, {
    type: "system_alert", severity: code === "test_payment_on_live" || code === "authorized_not_captured" ? "warning" : "critical",
    title: order ? `Online payment needs attention — order #${order.orderNumber}` : "Online payment needs attention",
    body: FLAG_TEXT[code],
    entityType: order ? "order" : "payment_gateway_event", entityId: order?.id,
    branchId: order?.branchId,
    targets: [{ role: "owner" }],
    channels: ["in_app"],
  }, tx);
  return finish(`flagged:${code}`, order?.id);
}
