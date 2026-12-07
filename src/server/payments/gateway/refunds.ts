import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders } from "@/server/ordering/schema";
import { money } from "@/server/ordering/service";
import { orderPayments, type OrderPayment } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { issueRefund, type RefundActor, type RefundInput, type RefundResult } from "@/server/pos/refund";
import { PosRefundError } from "@/server/pos/errors";
import { resolveAuthorizer } from "@/server/pos/grants";
import { gatewayRefundAttempts, type GatewayRefundAttempt } from "./schema";
import { loadTenantGateway } from "./config";
import { toMinorUnits } from "./minor-units";
import type { GatewayActionResult } from "./types";

/**
 * Refunds of online-paid orders go back through the merchant's gateway
 * (addendum §A7). Every refund entry point — the dashboard refund form and the
 * POS refund route — calls `refundOrder`; an order with no gateway tender goes
 * straight to `issueRefund`, unchanged.
 *
 * THE RULE: a refund is RECORDED only after the gateway CONFIRMED it. A
 * declined refund records nothing; an unknown one (timeout, 5xx) records
 * nothing AND keeps its amount reserved, because the money may have moved —
 * the merchant checks Paymob before anything else happens on that order.
 *
 * The errors below extend `PosRefundError`, so both routes already turn them
 * into a 400 carrying the message.
 */

export class GatewayRefundError extends PosRefundError {
  constructor(message: string, public readonly kind: "method" | "unavailable" | "declined" | "unknown" | "pending" | "unrecorded" | "void_not_allowed") {
    super(message);
    this.name = "GatewayRefundError";
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

async function gatewayTender(tenantId: string, orderId: string): Promise<OrderPayment | null> {
  const [t] = await withTenant(tenantId, (tx) => tx.select().from(orderPayments)
    .where(and(eq(orderPayments.orderId, orderId), isNotNull(orderPayments.gatewayProvider), eq(orderPayments.status, "captured")))
    .limit(1));
  return t ?? null;
}

/** Whether refunds of this order must go through a gateway — for the refund screens. */
export async function orderRefundsViaGateway(tenantId: string, orderId: string): Promise<{ method: "card" | "wallet"; provider: string } | null> {
  const t = await gatewayTender(tenantId, orderId);
  return t ? { method: t.method === "wallet" ? "wallet" : "card", provider: t.gatewayProvider as string } : null;
}

export async function refundOrder(actor: RefundActor, input: RefundInput): Promise<RefundResult> {
  const tender = await gatewayTender(actor.tenantId, input.orderId);
  if (!tender) return issueRefund(actor, input);

  const payments = input.payments ?? [];
  if (!payments.length) throw new PosRefundError("A refund needs at least one refund payment");
  for (const p of payments) {
    if (!(typeof p.amount === "number" && Number.isFinite(p.amount) && p.amount > 0)) throw new PosRefundError("A refund payment must be a positive number");
    if (p.method !== "card" && (p.method as string) !== "wallet") {
      throw new GatewayRefundError("This order was paid online, so the refund goes back to the customer's card or wallet through Paymob. Choose card as the refund method.", "method");
    }
  }
  const total = round2(payments.reduce((s, p) => s + p.amount, 0));
  return runGatewayReversal(actor, input, tender, "refund", total);
}

/**
 * Cancels a card payment before settlement (Paymob: card only, "mostly" the
 * same business day). Recorded as a full refund so every ceiling and report
 * stays a plain sum; the tender is marked `voided`.
 */
export async function voidGatewayPayment(
  actor: RefundActor,
  input: Pick<RefundInput, "orderId" | "clientRefundId" | "reasonCode" | "reasonText" | "grantToken">,
): Promise<RefundResult> {
  const tender = await gatewayTender(actor.tenantId, input.orderId);
  if (!tender) throw new GatewayRefundError("This order has no online payment to void.", "void_not_allowed");
  if (tender.method !== "card") throw new GatewayRefundError("Only card payments can be voided. Refund this payment instead.", "void_not_allowed");
  const total = Number(tender.amount);
  return runGatewayReversal(actor, { ...input, kind: "full", lines: [], payments: [{ method: "card", amount: total }] }, tender, "void", total);
}

async function runGatewayReversal(actor: RefundActor, input: RefundInput, tender: OrderPayment, kind: "refund" | "void", total: number): Promise<RefundResult> {
  // Authorize BEFORE money moves at the gateway — issueRefund re-checks, but by
  // then the refund would already have happened.
  const authorizer = await resolveAuthorizer({ tenantId: actor.tenantId, cashierUserId: actor.actorUserId, permissions: actor.permissions }, "pos:refund", input.grantToken);

  const conn = await loadTenantGateway(actor.tenantId);
  if (!conn || conn.config.provider !== tender.gatewayProvider) {
    throw new GatewayRefundError("Paymob is not connected, so this online payment can't be refunded from here. Reconnect Paymob in Settings → Online payments, or refund it in Paymob directly.", "unavailable");
  }
  const amountMinor = toMinorUnits(money(total));
  const method: "card" | "wallet" = tender.method === "wallet" ? "wallet" : "card";

  // 1. Reserve (or resume) under the order's row lock.
  const attempt = await reserve(actor, input, tender, kind, total, amountMinor);

  if (attempt.status === "requested") {
    // 2. The gateway call — outside every transaction.
    const result: GatewayActionResult = kind === "void"
      ? await conn.gateway.void({ processorTxnId: tender.processorTxnId as string })
      : await conn.gateway.refund({ processorTxnId: tender.processorTxnId as string, amountMinor });
    await settleAttempt(actor, attempt, result);
    if (result.outcome === "declined") {
      throw new GatewayRefundError(
        kind === "void"
          ? "Paymob declined the void — it is only possible before the payment settles. Refund it instead."
          : `Paymob declined the refund (${result.reason}). Nothing was refunded or recorded.`,
        "declined",
      );
    }
    if (result.outcome === "unknown") {
      throw new GatewayRefundError("Paymob did not confirm the refund (no answer). It may or may not have gone through — check the payment in your Paymob dashboard before trying again. Nothing was recorded here.", "unknown");
    }
    attempt.status = "confirmed";
    attempt.processorTxnId = result.processorTxnId;
  }

  // 3. Confirmed by the gateway: record it. Idempotent on the clientRefundId,
  //    so a crash here is finished by submitting the same refund again.
  let recorded: RefundResult;
  try {
    recorded = await issueRefund(actor, {
      ...input,
      payments: [{ method: method as "card", amount: total, reference: `${tender.gatewayProvider}:${attempt.processorTxnId}` }],
    }, { provider: tender.gatewayProvider as string, processorTxnId: attempt.processorTxnId as string, method, authorizer });
  } catch (e) {
    console.error(`[payments] gateway ${kind} ${attempt.id} confirmed by the gateway but not recorded`, e instanceof Error ? e.name : "error");
    throw new GatewayRefundError(`Paymob confirmed the ${kind}, but it could not be recorded here (${e instanceof Error ? e.message : "error"}). Submit the same refund again to finish recording it — Paymob will not be asked twice.`, "unrecorded");
  }

  await withTenant(actor.tenantId, async (tx) => {
    await tx.update(gatewayRefundAttempts).set({ status: "recorded", refundId: recorded.refundId, updatedAt: new Date() })
      .where(eq(gatewayRefundAttempts.id, attempt.id));
    if (kind === "void") await tx.update(orderPayments).set({ status: "voided" }).where(eq(orderPayments.id, tender.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: actor.branchId, actorUserId: actor.actorUserId, fingerprint: emptyFingerprint() },
      {
        action: "payment.gateway_refund_recorded", entityType: "order", entityId: input.orderId,
        summary: `${kind === "void" ? "Void" : "Refund"} ${money(total)} confirmed by ${tender.gatewayProvider} and recorded`,
        metadata: { attemptId: attempt.id, kind, amount: money(total), refundId: recorded.refundId, processorTxnId: attempt.processorTxnId, originalTxnId: tender.processorTxnId },
      },
      tx,
    );
  });
  return recorded;
}

async function reserve(
  actor: RefundActor, input: RefundInput, tender: OrderPayment, kind: "refund" | "void", total: number, amountMinor: number,
): Promise<GatewayRefundAttempt> {
  return withTenant(actor.tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for("update").limit(1);
    if (!order) throw new PosRefundError("Unknown order");

    const [existing] = await tx.select().from(gatewayRefundAttempts)
      .where(and(eq(gatewayRefundAttempts.orderId, order.id), eq(gatewayRefundAttempts.clientRefundId, input.clientRefundId))).limit(1);
    if (existing) {
      if (existing.status === "confirmed" || existing.status === "recorded") return existing;
      if (existing.status === "declined") throw new GatewayRefundError("Paymob already declined this refund. Start a new refund if you want to try again.", "declined");
      throw new GatewayRefundError("This refund's outcome at Paymob is still unknown. Check the payment in your Paymob dashboard.", "pending");
    }

    if (order.status === "cancelled" || order.status === "rejected") throw new PosRefundError("A voided order has no settled money to refund");
    if (order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification") throw new PosRefundError("An unpaid order has nothing to refund — void it instead");

    const open = await tx.select().from(gatewayRefundAttempts)
      .where(and(eq(gatewayRefundAttempts.orderId, order.id), inArray(gatewayRefundAttempts.status, ["requested", "confirmed", "unknown"])));
    if (open.some((a) => a.status === "unknown" || a.status === "requested")) {
      throw new GatewayRefundError("Another refund on this order is still unconfirmed at Paymob. Check it in your Paymob dashboard first.", "pending");
    }
    // Ceiling: what was paid, minus what is already refunded, minus what the
    // gateway confirmed but this system has not yet recorded.
    const tenders = await tx.select({ amount: orderPayments.amount }).from(orderPayments).where(eq(orderPayments.orderId, order.id));
    const prior = await tx.select({ amount: refundPayments.amount }).from(refundPayments)
      .innerJoin(refunds, eq(refundPayments.refundId, refunds.id)).where(eq(refunds.orderId, order.id));
    const inFlight = open.filter((a) => a.status === "confirmed").reduce((s, a) => s + Number(a.amount), 0);
    const refundable = round2(tenders.reduce((s, t) => s + Number(t.amount), 0) - prior.reduce((s, r) => s + Number(r.amount), 0) - inFlight);
    if (total > refundable + 0.001) throw new PosRefundError("Refund exceeds the amount still refundable");
    if (kind === "void" && (prior.length > 0 || inFlight > 0)) throw new GatewayRefundError("A payment that has been partly refunded can't be voided.", "void_not_allowed");

    const [attempt] = await tx.insert(gatewayRefundAttempts).values({
      tenantId: actor.tenantId, orderId: order.id, clientRefundId: input.clientRefundId, kind,
      provider: tender.gatewayProvider as string, amount: money(total), amountMinor, requestedByUserId: actor.actorUserId,
    }).returning();
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: actor.branchId, actorUserId: actor.actorUserId, fingerprint: emptyFingerprint() },
      {
        action: "payment.gateway_refund_requested", entityType: "order", entityId: order.id,
        summary: `${kind === "void" ? "Void" : "Refund"} ${money(total)} sent to ${tender.gatewayProvider}`,
        metadata: { attemptId: attempt.id, kind, amount: money(total), originalTxnId: tender.processorTxnId },
      },
      tx,
    );
    return attempt;
  });
}

async function settleAttempt(actor: RefundActor, attempt: GatewayRefundAttempt, result: GatewayActionResult): Promise<void> {
  await withTenant(actor.tenantId, async (tx) => {
    const status = result.outcome === "succeeded" ? "confirmed" : result.outcome;
    await tx.update(gatewayRefundAttempts).set({
      status,
      processorTxnId: result.outcome === "succeeded" ? result.processorTxnId : null,
      failureReason: result.outcome === "succeeded" ? null : result.reason.slice(0, 120),
      updatedAt: new Date(),
    }).where(eq(gatewayRefundAttempts.id, attempt.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: actor.branchId, actorUserId: actor.actorUserId, fingerprint: emptyFingerprint() },
      {
        action: `payment.gateway_refund_${status}`, entityType: "order", entityId: attempt.orderId,
        summary: `Gateway ${attempt.kind} ${attempt.amount}: ${status}`,
        metadata: { attemptId: attempt.id, kind: attempt.kind, amount: attempt.amount, outcome: result.outcome, ...(result.outcome === "succeeded" ? { processorTxnId: result.processorTxnId } : { reason: result.reason }) },
      },
      tx,
    );
  });
}
