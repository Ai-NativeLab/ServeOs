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
import { loadTenantGateway, resolveDisconnectedGatewayTenant, resolveGatewayTenant } from "./config";
import { peekWebhookAccount } from "./registry";
import { toMinorUnits } from "./minor-units";
import { amountDueUpFront } from "@/lib/deposit";
import { WebhookPayloadError, WebhookSignatureError } from "./errors";
import type { GatewayProvider, ParsedWebhook, PaymentGateway, RawWebhook } from "./types";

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
  | "authorized_not_captured" | "unknown_order" | "verification_failed";

/**
 * What the gateway's own transaction inquiry said about a callback that would
 * mark an order paid (#49 review). `verified` carries the callback with the
 * INQUIRY's amount, currency, live flag and status in place of the callback's.
 */
export type Verification =
  | { outcome: "verified"; facts: ParsedWebhook }
  | { outcome: "unreachable" }
  | { outcome: "mismatch"; reason: "not_found" | "order" | "not_successful" | "reversed" };

export async function verifyWithGateway(gateway: PaymentGateway, p: ParsedWebhook): Promise<Verification> {
  const r = await gateway.inquireTransaction({ processorTxnId: p.processorTxnId });
  if (r.outcome === "unreachable") return { outcome: "unreachable" };
  if (r.outcome === "not_found") return { outcome: "mismatch", reason: "not_found" };
  const t = r.txn;
  if (t.gatewayOrderId !== p.gatewayOrderId) return { outcome: "mismatch", reason: "order" };
  // Not settled at the gateway yet: ask again later rather than decide now.
  if (t.pending) return { outcome: "unreachable" };
  if (!t.success) return { outcome: "mismatch", reason: "not_successful" };
  if (t.isVoided || t.isRefunded) return { outcome: "mismatch", reason: "reversed" };
  return {
    outcome: "verified",
    facts: { ...p, amountMinor: t.amountMinor, currency: t.currency, isLive: t.isLive, status: t.isAuth ? "authorized" : "succeeded" },
  };
}

export type WebhookResult =
  | { http: 200; outcome: "applied" | "duplicate" | "ignored" | "failed_attempt" | "unverified" | `flagged:${FlagCode}`; orderId?: string }
  | { http: 400; outcome: "malformed" }
  | { http: 429; outcome: "rate_limited" }
  | { http: 401; outcome: "bad_signature" };

const HMAC_RE = /^[0-9a-fA-F]{128}$/;

/**
 * #49 review: callbacks per claimed gateway account per minute, checked BEFORE
 * any database read. A forged signature costs a routing read, a config read
 * and a decrypt; this bounds that per account. Per server instance (memory),
 * not global — deliberately: a shared counter would itself cost the database
 * work it exists to avoid. A restaurant's genuine callbacks are far below it.
 */
export const WEBHOOK_LIMIT_PER_MINUTE = 120;
const webhookWindows = new Map<string, { start: number; count: number }>();

function webhookAllowed(key: string, now: number): boolean {
  const w = webhookWindows.get(key);
  if (!w || now - w.start >= 60_000) {
    if (webhookWindows.size > 10_000) webhookWindows.clear();
    webhookWindows.set(key, { start: now, count: 1 });
    return true;
  }
  w.count++;
  return w.count <= WEBHOOK_LIMIT_PER_MINUTE;
}

export function resetWebhookRateLimitForTests(): void {
  webhookWindows.clear();
}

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
  if (!webhookAllowed(`${provider}:${claimed.merchantAccountId}`, Date.now())) return { http: 429, outcome: "rate_limited" };

  const tenantId = await resolveGatewayTenant(provider, claimed.merchantAccountId);
  // Unknown account: nothing to verify with, nothing to store. 200 so a
  // misconfigured sender does not retry forever against us. An account its
  // tenant DISCONNECTED may still be finishing a payment that was in progress.
  if (!tenantId) {
    const former = await resolveDisconnectedGatewayTenant(provider, claimed.merchantAccountId);
    return former ? callbackAfterDisconnect(former, provider, raw) : { http: 200, outcome: "ignored" };
  }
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

  // #49 review: a callback that would mark an order paid is confirmed with the
  // gateway's own inquiry first — outside any transaction (network) — and the
  // inquiry's facts decide. A failed or pending callback changes no money and
  // needs none.
  const verification = parsed.kind === "payment" && parsed.status === "succeeded" ? await verifyWithGateway(conn.gateway, parsed) : null;
  const result = await withTenant(tenantId, (tx) => apply(tx, tenantId, conn.config, parsed, raw, verification));
  if (result.outcome === "applied" && result.orderId) {
    // Post-commit, like every other order change: the dashboard and the
    // shopper's order page refetch on this.
    await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [result.orderId] });
  }
  return result;
}

/** Evidence rows kept per order for callbacks that arrive after a disconnect. */
const AFTER_DISCONNECT_PER_ORDER = 5;

/**
 * #49 review: a success callback for a payment that was IN PROGRESS when the
 * tenant disconnected. The keys are gone, so nothing can verify it — but the
 * customer may well have paid. It is stored as `unverified` (which holds the
 * order from expiring), audited, and the owner is alerted once per order. If
 * the owner reconnects the same account, the payments worker verifies it
 * (signature with the new keys, then the transaction inquiry) and applies it.
 * Anything not matching an open attempt is ignored without storing a row.
 */
async function callbackAfterDisconnect(tenantId: string, provider: GatewayProvider, raw: RawWebhook): Promise<WebhookResult> {
  let obj: Record<string, unknown>;
  try {
    const body = JSON.parse(raw.body) as { obj?: unknown };
    obj = typeof body.obj === "object" && body.obj !== null ? (body.obj as Record<string, unknown>) : {};
  } catch {
    return { http: 400, outcome: "malformed" };
  }
  const id = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === "string" && /^\d{1,20}$/.test(v) ? v : null);
  const order = typeof obj.order === "object" && obj.order !== null ? (obj.order as Record<string, unknown>) : {};
  const txnId = id(obj.id);
  const gatewayOrderId = id(order.id);
  const looksPaid = obj.success === true && obj.pending !== true && obj.is_refunded !== true && obj.is_voided !== true && obj.has_parent_transaction !== true;
  if (!txnId || !gatewayOrderId || !looksPaid) return { http: 200, outcome: "ignored" };

  const out = await withTenant(tenantId, async (tx) => {
    const [attempt] = await tx.select().from(paymentAttempts)
      .where(and(eq(paymentAttempts.provider, provider), eq(paymentAttempts.gatewayOrderId, gatewayOrderId), eq(paymentAttempts.status, "created"))).limit(1);
    if (!attempt) return null;
    const [{ n }] = await tx.select({ n: count() }).from(paymentGatewayEvents)
      .where(and(eq(paymentGatewayEvents.orderId, attempt.orderId), eq(paymentGatewayEvents.kind, "after_disconnect")));
    if (Number(n) >= AFTER_DISCONNECT_PER_ORDER) return null;
    const [event] = await tx.insert(paymentGatewayEvents).values({
      tenantId, provider, eventKey: `after_disconnect:${txnId}`, processorTxnId: txnId, gatewayOrderId, orderId: attempt.orderId,
      kind: "after_disconnect", signatureValid: false, outcome: "unverified", rawPayload: rawPayload(raw), processedAt: new Date(),
    }).onConflictDoNothing().returning({ id: paymentGatewayEvents.id });
    if (!event) return { orderId: attempt.orderId };
    if (Number(n) === 0) {
      const [o] = await tx.select().from(orders).where(eq(orders.id, attempt.orderId)).limit(1);
      await recordAuditEvent(
        { tenantId, branchId: o?.branchId ?? null, actorUserId: null, fingerprint: emptyFingerprint() },
        {
          action: "payment.gateway_callback_after_disconnect", entityType: "order", entityId: attempt.orderId,
          summary: `Online payment reported for order #${o?.orderNumber ?? ""} after the gateway was disconnected (unverified)`,
          metadata: { provider, processorTxnId: txnId, gatewayOrderId, attemptId: attempt.id },
          actorType: "system",
        },
        tx,
      );
      await notify({ tenantId }, {
        type: "system_alert", severity: "critical",
        title: `Online payment after disconnect — order #${o?.orderNumber ?? ""}`,
        body: "Paymob reported a successful payment for this order after you disconnected Paymob, so ServeOS cannot verify it. The order is held, not marked paid. Check the payment in your Paymob dashboard; reconnecting the same Paymob account lets ServeOS verify and apply it automatically.",
        entityType: "order", entityId: attempt.orderId, branchId: o?.branchId,
        targets: [{ role: "owner" }], channels: ["in_app"],
      }, tx);
    }
    return { orderId: attempt.orderId };
  });
  return out ? { http: 200, outcome: "unverified", orderId: out.orderId } : { http: 200, outcome: "ignored" };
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
  verification_failed: "A payment callback could not be confirmed with Paymob (Paymob reports the transaction as failed, reversed, for another order, or unknown). The order was NOT marked paid. Check the transaction in your Paymob dashboard.",
};

type Finish = (outcome: Extract<WebhookResult, { http: 200 }>["outcome"], orderId?: string) => Promise<WebhookResult>;

async function apply(tx: Tx, tenantId: string, config: PaymentGatewayConfig, p: ParsedWebhook, raw: RawWebhook, verification: Verification | null): Promise<WebhookResult> {
  const provider = config.provider;
  // 1. Idempotency: the stored event IS the dedupe. A concurrent duplicate
  //    blocks on the unique index until this transaction ends, then no-ops.
  const [event] = await tx.insert(paymentGatewayEvents).values({
    tenantId, provider, eventKey: p.eventKey, processorTxnId: p.processorTxnId, gatewayOrderId: p.gatewayOrderId,
    kind: p.kind, signatureValid: true, rawPayload: rawPayload(raw),
  }).onConflictDoNothing().returning({ id: paymentGatewayEvents.id });
  if (!event) return { http: 200, outcome: "duplicate" };

  return decide(tx, tenantId, config, p, verification, finisher(tx, event.id));
}

/** Records the decision on the stored event (its `outcome` and order). */
export function finisher(tx: Tx, eventId: string): Finish {
  return async (outcome, orderId) => {
    await tx.update(paymentGatewayEvents).set({ outcome, orderId: orderId ?? null, processedAt: new Date() }).where(eq(paymentGatewayEvents.id, eventId));
    return { http: 200, outcome, ...(orderId ? { orderId } : {}) };
  };
}

/**
 * Everything after the event is stored: shared by the webhook and by the
 * payments worker's retry of an `unverified` event (`./worker`).
 */
export async function decide(
  tx: Tx, tenantId: string, config: PaymentGatewayConfig, callback: ParsedWebhook, verification: Verification | null, finish: Finish,
): Promise<WebhookResult> {
  const provider = config.provider;
  let p = callback;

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
  // #49 review: from here on, the gateway's inquiry — not the callback — is
  // what is believed. No answer: the payment stays pending (attempt still
  // `created`, order not expired) and the payments worker asks again.
  if (p.status === "succeeded") {
    if (!verification || verification.outcome === "unreachable") return finish("unverified", order.id);
    if (verification.outcome === "mismatch") return flag(tx, tenantId, order, attempt, p, "verification_failed", finish);
    p = verification.facts;
  }
  if (p.status === "authorized") return flag(tx, tenantId, order, attempt, p, "authorized_not_captured", finish);

  // 4. A captured payment. Every check before money is recorded.
  // #49 review: a not-live (test) payment pays only an attempt created in test
  // mode — i.e. the owner's preview — and never on a live connection.
  if (!p.isLive && (config.mode === "live" || attempt.mode !== "test")) return flag(tx, tenantId, order, attempt, p, "test_payment_on_live", finish);
  // #232: a deposit order is paid its stored deposit up front, every other
  // order its total — the same figure `startOrderPayment` asked the gateway for.
  const dueUpFront = amountDueUpFront(order);
  const isDeposit = order.depositAmount !== null;
  if (p.amountMinor !== attempt.amountMinor || p.currency !== attempt.currency || attempt.amountMinor !== toMinorUnits(dueUpFront)) {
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
    amount: dueUpFront,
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
  const [updated] = await tx.update(orders).set({ paymentStatus: isDeposit ? "partially_paid" : "paid", updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.paymentStatus, "unpaid"))).returning();
  if (!updated) throw new Error("order payment state moved under its own row lock");
  await tx.update(paymentAttempts).set({ status: "succeeded", processorTxnId: p.processorTxnId, updatedAt: new Date() })
    .where(eq(paymentAttempts.id, attempt.id));
  await recordAuditEvent(
    { tenantId, branchId: order.branchId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "payment.gateway_captured", entityType: "order", entityId: order.id,
      summary: `Online payment confirmed by ${provider} for order #${order.orderNumber}`,
      metadata: { provider, processorTxnId: p.processorTxnId, gatewayOrderId: p.gatewayOrderId, amount: dueUpFront, currency: p.currency, method: order.paymentMethod, isLive: p.isLive, attemptId: attempt.id, ...(isDeposit ? { deposit: true } : {}) },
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
