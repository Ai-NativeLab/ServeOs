import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders } from "@/server/ordering/schema";
import { money } from "@/server/ordering/service";
import { orderPayments, type OrderPayment } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import {
  issueRefund, checkRefundRequest, lockRefundableOrder, checkRefundAgainstOrder,
  type RefundActor, type RefundInput, type RefundLineInput, type RefundResult,
} from "@/server/pos/refund";
import { notify } from "@/server/notifications/service";
import { PosRefundError } from "@/server/pos/errors";
import { resolveAuthorizer } from "@/server/pos/grants";
import { gatewayRefundAttempts, type GatewayRefundAttempt } from "./schema";
import { loadTenantGateway } from "./config";
import { toMinorUnits } from "./minor-units";
import { refundableBySource } from "@/server/payments/deposits/refund-sources";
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
  const deposit = await depositFacts(actor.tenantId, input.orderId);
  if (deposit) return refundDepositOrder(actor, input, tender, deposit);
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
  // A cancelled/rejected order whose online payment was captured still holds
  // the customer's money: refunding it is exactly what the owner must be able
  // to do (e.g. after the automatic refund on cancel was declined).
  return runGatewayReversal(actor, input, tender, "refund", total, { allowClosedOrder: true });
}

/** #232: the facts that route a refund of a deposit order. Null for every other order. */
async function depositFacts(tenantId: string, orderId: string): Promise<{ closed: boolean; paymentStatus: string } | null> {
  const [o] = await withTenant(tenantId, (tx) => tx.select({ depositAmount: orders.depositAmount, status: orders.status, paymentStatus: orders.paymentStatus })
    .from(orders).where(eq(orders.id, orderId)).limit(1));
  if (!o || o.depositAmount === null) return null;
  return { closed: o.status === "cancelled" || o.status === "rejected", paymentStatus: o.paymentStatus };
}

/**
 * #232 (design §5): each part of a deposit order's money goes back the way it
 * came. Card/wallet refund payments on an order whose deposit was paid online
 * go through the gateway, bounded by what the gateway holds; every other
 * method is recorded directly, bounded by what was taken by hand. One refund
 * never mixes the two. Before the balance is in, a deposit is refunded only
 * once the order is cancelled or rejected.
 */
async function refundDepositOrder(
  actor: RefundActor, input: RefundInput, tender: OrderPayment | null, deposit: { closed: boolean; paymentStatus: string },
): Promise<RefundResult> {
  if (deposit.paymentStatus === "partially_paid" && !deposit.closed) {
    throw new PosRefundError("This order is still going ahead with its deposit. Cancel the order to refund the deposit, or record the balance first.");
  }
  const payments = input.payments ?? [];
  const online = (m: string) => m === "card" || m === "wallet";

  // #232 review: route by how the money was actually TAKEN, never by the
  // refund's method alone — a balance paid on a card terminal (at the till or
  // recorded on the dashboard) is card money that never went through Paymob.
  let route: "gateway" | "in_person";
  if (input.source === "online") route = "gateway";
  else if (input.source === "in_person") route = "in_person";
  else if (!payments.some((p) => online(p.method))) route = "in_person";
  else {
    const { gatewayMinor, byHandCardMinor } = await withTenant(actor.tenantId, async (tx) => ({
      ...(await refundableBySource(tx, input.orderId)),
      byHandCardMinor: (await tx.select({ amount: orderPayments.amount }).from(orderPayments)
        .where(and(eq(orderPayments.orderId, input.orderId), isNull(orderPayments.gatewayProvider), eq(orderPayments.method, "card"))))
        .reduce((n, r) => n + Math.round(Number(r.amount) * 100), 0),
    }));
    const gatewayLeft = tender !== null && gatewayMinor > 0;
    if (gatewayLeft && byHandCardMinor > 0) {
      throw new GatewayRefundError("This order was paid by card both online (Paymob) and in person (card terminal). Choose where this card refund goes: back online through Paymob, or in person.", "method");
    }
    route = gatewayLeft ? "gateway" : "in_person";
  }

  if (route === "gateway") {
    if (!tender) throw new GatewayRefundError("Nothing on this order was paid online, so nothing can be refunded online through Paymob. Refund it in person.", "method");
    if (!payments.length) throw new PosRefundError("A refund needs at least one refund payment");
    if (!payments.every((p) => online(p.method))) {
      throw new GatewayRefundError("Refund the online deposit (by card) and the amount paid in person separately — one refund goes back one way.", "method");
    }
    for (const p of payments) {
      if (!(typeof p.amount === "number" && Number.isFinite(p.amount) && p.amount > 0)) throw new PosRefundError("A refund payment must be a positive number");
    }
    const total = round2(payments.reduce((s, p) => s + p.amount, 0));
    return runGatewayReversal(actor, input, tender, "refund", total, { allowClosedOrder: true });
  }
  return issueRefund(actor, input, undefined, { allowClosedOrder: true, byHandOnly: true });
}

/**
 * #49 review: the store cancelled or rejected an order that was paid online.
 * The remaining paid amount goes back through the gateway, authorized by the
 * user who cancelled (cancelling is the decision; there is no separate refund
 * grant to ask for). If the gateway does not confirm — declined, no answer,
 * or no longer connected — the order stays cancelled and the owner is alerted
 * and audited: the money is still captured and someone has to act.
 *
 * Never throws: the cancel has already committed.
 */
export async function refundCancelledOnlineOrder(tenantId: string, orderId: string, userId: string): Promise<"refunded" | "nothing_to_refund" | "flagged"> {
  let order: { branchId: string; orderNumber: number } | undefined;
  try {
    const tender = await gatewayTender(tenantId, orderId);
    if (!tender) return "nothing_to_refund";
    const facts = await withTenant(tenantId, async (tx) => {
      const [o] = await tx.select({ branchId: orders.branchId, orderNumber: orders.orderNumber, depositAmount: orders.depositAmount }).from(orders).where(eq(orders.id, orderId)).limit(1);
      // #232: a deposit order sends back only what the GATEWAY holds; money
      // taken by hand is flagged for a manual refund (`flagDepositRefundDue`).
      if (o?.depositAmount != null) return { o, remaining: (await refundableBySource(tx, orderId)).gatewayMinor / 100 };
      const paid = await tx.select({ amount: orderPayments.amount }).from(orderPayments).where(eq(orderPayments.orderId, orderId));
      const back = await tx.select({ amount: refunds.totalAmount }).from(refunds).where(eq(refunds.orderId, orderId));
      return { o, remaining: round2(paid.reduce((n, r) => n + Number(r.amount), 0) - back.reduce((n, r) => n + Number(r.amount), 0)) };
    });
    order = facts.o;
    if (!order || facts.remaining <= 0.001) return "nothing_to_refund";
    const method: "card" | "wallet" = tender.method === "wallet" ? "wallet" : "card";
    await runGatewayReversal(
      { tenantId, branchId: order.branchId, actorUserId: userId, permissions: [] },
      {
        orderId, kind: "full", lines: [], payments: [{ method: method as "card", amount: facts.remaining }],
        reasonCode: "other", reasonText: "Order cancelled after online payment — refunded automatically",
        clientRefundId: `cancel:${orderId}`,
      },
      tender, "refund", facts.remaining, { allowClosedOrder: true, authorizer: userId },
    );
    return "refunded";
  } catch (e) {
    const why = e instanceof GatewayRefundError ? e.kind : e instanceof PosRefundError ? "refused" : "error";
    console.error(`[payments] automatic refund of cancelled order ${orderId} did not complete (${why})`);
    try {
      await withTenant(tenantId, async (tx) => {
        await recordAuditEvent(
          { tenantId, branchId: order?.branchId ?? null, actorUserId: userId, fingerprint: emptyFingerprint() },
          {
            action: "payment.gateway_cancel_refund_failed", entityType: "order", entityId: orderId,
            summary: `Order${order ? ` #${order.orderNumber}` : ""} cancelled after online payment; automatic refund not completed (${why})`,
            metadata: { reason: why, message: e instanceof Error ? e.message.slice(0, 300) : null },
          },
          tx,
        );
        await notify({ tenantId }, {
          type: "system_alert", severity: "critical",
          title: `Refund needed — cancelled order${order ? ` #${order.orderNumber}` : ""} was paid online`,
          body: `This order was cancelled after the customer paid online, and the automatic refund through Paymob did not complete${why === "unknown" ? " (Paymob did not answer — it may still have gone through)" : ""}. The customer's money is still with you. Open the order to refund it, or refund it in your Paymob dashboard.`,
          entityType: "order", entityId: orderId, branchId: order?.branchId,
          targets: [{ role: "owner" }], channels: ["in_app"],
        }, tx);
      });
    } catch (alertErr) {
      console.error(`[payments] cancel-refund alert failed for order ${orderId}`, alertErr instanceof Error ? alertErr.name : "error");
    }
    return "flagged";
  }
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
  // #232: a void reverses the WHOLE online payment — on a deposit order that is
  // the deposit, which goes back only once the order is cancelled (as a refund).
  if (await depositFacts(actor.tenantId, input.orderId)) {
    throw new GatewayRefundError("This order was paid with a deposit. Cancel the order to refund the deposit, or refund it instead of voiding.", "void_not_allowed");
  }
  const total = Number(tender.amount);
  return runGatewayReversal(actor, { ...input, kind: "full", lines: [], payments: [{ method: "card", amount: total }] }, tender, "void", total);
}

/** What `reserve` validated, stored on the attempt and recorded verbatim once the gateway confirms. */
export type StoredRefundRequest = {
  kind: RefundInput["kind"];
  lines: RefundLineInput[];
  reasonCode: RefundInput["reasonCode"];
  reasonText: string | null;
  shiftId: string | null;
  method: "card" | "wallet";
  /** Resolved BEFORE the money moved; a manager grant is single-use, so it is never resolved twice. */
  authorizer: string;
  allowClosedOrder: boolean;
};

export type ReversalOptions = {
  /** Set by the cancel/reject path only: the order is already closed and its money goes back automatically. */
  allowClosedOrder?: boolean;
  /** Already resolved by a caller that authorized the action another way (the cancel path: the user who cancelled). */
  authorizer?: string;
};

async function findAttempt(tenantId: string, orderId: string, clientRefundId: string): Promise<GatewayRefundAttempt | null> {
  const [a] = await withTenant(tenantId, (tx) => tx.select().from(gatewayRefundAttempts)
    .where(and(eq(gatewayRefundAttempts.orderId, orderId), eq(gatewayRefundAttempts.clientRefundId, clientRefundId))).limit(1));
  return a ?? null;
}

function refuseExisting(existing: GatewayRefundAttempt): never {
  if (existing.status === "declined") throw new GatewayRefundError("Paymob already declined this refund. Start a new refund if you want to try again.", "declined");
  if (existing.status === "released") throw new GatewayRefundError("This refund was checked with Paymob and did not go through. Start a new refund if you want to try again.", "declined");
  throw new GatewayRefundError("This refund's outcome at Paymob is still unknown. Check the payment in your Paymob dashboard.", "pending");
}

async function runGatewayReversal(
  actor: RefundActor, input: RefundInput, tender: OrderPayment, kind: "refund" | "void", total: number, opts: ReversalOptions = {},
): Promise<RefundResult> {
  const method: "card" | "wallet" = tender.method === "wallet" ? "wallet" : "card";

  // 0. A resubmission of a refund the gateway already answered: finish or
  //    replay it from what was validated then — no new validation of the
  //    resubmitted body, no second authorization (its grant was spent on the
  //    first submission), and no second gateway call.
  const existing = await findAttempt(actor.tenantId, input.orderId, input.clientRefundId);
  if (existing?.status === "recorded") return recordedResult(actor.tenantId, existing);
  if (existing?.status === "confirmed") return recordConfirmed(actor, existing, tender, input);
  if (existing) refuseExisting(existing);

  // 1. Everything `issueRefund` would refuse, refused NOW — before any money
  //    moves. The request-only checks here, the order-dependent ones under the
  //    order lock in `reserve`.
  checkRefundRequest(input, method);

  const conn = await loadTenantGateway(actor.tenantId);
  if (!conn || conn.config.provider !== tender.gatewayProvider) {
    throw new GatewayRefundError("Paymob is not connected, so this online payment can't be refunded from here. Reconnect Paymob in Settings → Online payments, or refund it in Paymob directly.", "unavailable");
  }
  // Authorize BEFORE money moves at the gateway (and after the cheap refusals,
  // so a single-use manager grant is not spent on a request that was never
  // going to be sent).
  const authorizer = opts.authorizer ?? await resolveAuthorizer({ tenantId: actor.tenantId, cashierUserId: actor.actorUserId, permissions: actor.permissions }, "pos:refund", input.grantToken);
  const amountMinor = toMinorUnits(money(total));

  // 2. Validate against the order and reserve, under the order's row lock.
  const attempt = await reserve(actor, input, tender, kind, total, amountMinor, {
    kind: input.kind, lines: input.lines ?? [], reasonCode: input.reasonCode, reasonText: input.reasonText ?? null,
    shiftId: input.shiftId ?? null, method, authorizer, allowClosedOrder: opts.allowClosedOrder === true,
  });
  if (attempt.status === "recorded") return recordedResult(actor.tenantId, attempt);
  if (attempt.status === "confirmed") return recordConfirmed(actor, attempt, tender, input);

  // 3. The gateway call — outside every transaction.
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
    await alertUnknownRefund(actor.tenantId, attempt);
    throw new GatewayRefundError("Paymob did not confirm the refund (no answer). It may or may not have gone through — ServeOS will check with Paymob automatically, or check the payment in your Paymob dashboard and mark it resolved on the order page. Nothing was recorded here.", "unknown");
  }
  return recordConfirmed(actor, { ...attempt, status: "confirmed", processorTxnId: result.processorTxnId }, tender, input);
}

async function recordedResult(tenantId: string, attempt: GatewayRefundAttempt): Promise<RefundResult> {
  return withTenant(tenantId, async (tx) => {
    const [r] = await tx.select().from(refunds).where(eq(refunds.id, attempt.refundId as string)).limit(1);
    const [o] = await tx.select({ paymentStatus: orders.paymentStatus }).from(orders).where(eq(orders.id, attempt.orderId)).limit(1);
    return { refundId: attempt.refundId as string, totalAmount: Number(r?.totalAmount ?? attempt.amount), paymentStatus: o.paymentStatus, idempotent: true };
  });
}

/**
 * Records a refund the gateway CONFIRMED. Writes what `reserve` validated (the
 * stored request), under the attempt's own id as the refund's clientRefundId
 * (addendum §A7), so a crash between the two writes is finished by submitting
 * again — or by the payments worker — and never records twice.
 */
export async function recordConfirmed(
  actor: RefundActor, attempt: GatewayRefundAttempt, tender: OrderPayment, fallback?: RefundInput,
): Promise<RefundResult> {
  const stored = attempt.request as StoredRefundRequest | null;
  const method: "card" | "wallet" = stored?.method ?? (tender.method === "wallet" ? "wallet" : "card");
  const amount = Number(attempt.amount);
  // An attempt reserved before requests were stored (none in production) is recorded from the resubmission.
  const base: Pick<RefundInput, "kind" | "lines" | "reasonCode" | "reasonText" | "shiftId"> = stored
    ? { kind: stored.kind, lines: stored.lines, reasonCode: stored.reasonCode, reasonText: stored.reasonText ?? undefined, shiftId: stored.shiftId }
    : { kind: fallback?.kind ?? "full", lines: fallback?.lines ?? [], reasonCode: fallback?.reasonCode ?? "other", reasonText: fallback?.reasonText, shiftId: fallback?.shiftId ?? null };
  const authorizer = stored?.authorizer ?? actor.actorUserId;
  const reference = attempt.processorTxnId ? `${tender.gatewayProvider}:${attempt.processorTxnId}` : `${tender.gatewayProvider}:inquiry`;

  let recorded: RefundResult;
  try {
    recorded = await issueRefund(actor, {
      ...base,
      orderId: attempt.orderId,
      clientRefundId: attempt.id,
      payments: [{ method: method as "card", amount, reference }],
    }, {
      provider: tender.gatewayProvider as string, processorTxnId: attempt.processorTxnId, method, authorizer,
      allowClosedOrder: stored?.allowClosedOrder === true,
    });
  } catch (e) {
    console.error(`[payments] gateway ${attempt.kind} ${attempt.id} confirmed by the gateway but not recorded`, e instanceof Error ? e.name : "error");
    throw new GatewayRefundError(`Paymob confirmed the ${attempt.kind}, but it could not be recorded here (${e instanceof Error ? e.message : "error"}). Submit the same refund again to finish recording it — Paymob will not be asked twice.`, "unrecorded");
  }

  await withTenant(actor.tenantId, async (tx) => {
    await tx.update(gatewayRefundAttempts).set({ status: "recorded", refundId: recorded.refundId, updatedAt: new Date() })
      .where(eq(gatewayRefundAttempts.id, attempt.id));
    if (attempt.kind === "void") await tx.update(orderPayments).set({ status: "voided" }).where(eq(orderPayments.id, tender.id));
    await recordAuditEvent(
      { tenantId: actor.tenantId, branchId: actor.branchId, actorUserId: actor.actorUserId, fingerprint: emptyFingerprint() },
      {
        action: "payment.gateway_refund_recorded", entityType: "order", entityId: attempt.orderId,
        summary: `${attempt.kind === "void" ? "Void" : "Refund"} ${money(amount)} confirmed by ${tender.gatewayProvider} and recorded`,
        metadata: { attemptId: attempt.id, kind: attempt.kind, amount: money(amount), refundId: recorded.refundId, processorTxnId: attempt.processorTxnId, originalTxnId: tender.processorTxnId },
      },
      tx,
    );
  });
  return recorded;
}

async function reserve(
  actor: RefundActor, input: RefundInput, tender: OrderPayment, kind: "refund" | "void", total: number, amountMinor: number, request: StoredRefundRequest,
): Promise<GatewayRefundAttempt> {
  return withTenant(actor.tenantId, async (tx) => {
    const order = await lockRefundableOrder(tx, actor, input.orderId, { allowClosedOrder: request.allowClosedOrder });

    const [existing] = await tx.select().from(gatewayRefundAttempts)
      .where(and(eq(gatewayRefundAttempts.orderId, order.id), eq(gatewayRefundAttempts.clientRefundId, input.clientRefundId))).limit(1);
    if (existing) {
      if (existing.status === "confirmed" || existing.status === "recorded") return existing;
      refuseExisting(existing);
    }

    // One gateway refund in flight per order: requested (being sent), unknown
    // (may have moved money) and confirmed-not-yet-recorded all block the next
    // one, so the next one is validated against everything that has happened.
    const open = await tx.select().from(gatewayRefundAttempts)
      .where(and(eq(gatewayRefundAttempts.orderId, order.id), inArray(gatewayRefundAttempts.status, ["requested", "confirmed", "unknown"])));
    if (open.some((a) => a.status === "confirmed")) {
      throw new GatewayRefundError("An earlier refund on this order was confirmed by Paymob but is not recorded yet. Submit that refund again to finish recording it first.", "pending");
    }
    if (open.length > 0) {
      throw new GatewayRefundError("Another refund on this order is still unconfirmed at Paymob. Check it in your Paymob dashboard first.", "pending");
    }

    // Ceiling, line ownership and quantities, partial lines = payments: the
    // same function `issueRefund` will run when it records this.
    await checkRefundAgainstOrder(tx, { orderId: order.id, kind: request.kind, lines: request.lines, thisTotal: round2(total) });
    // #232: on a deposit order the gateway can give back only what it took.
    if (order.depositAmount !== null && amountMinor > (await refundableBySource(tx, order.id)).gatewayMinor) {
      throw new PosRefundError("Refund exceeds what was paid online that is still refundable — refund the rest the way it was paid");
    }
    if (kind === "void") {
      const prior = await tx.select({ id: refunds.id }).from(refunds).where(eq(refunds.orderId, order.id)).limit(1);
      if (prior.length > 0) throw new GatewayRefundError("A payment that has been partly refunded can't be voided.", "void_not_allowed");
    }

    const [attempt] = await tx.insert(gatewayRefundAttempts).values({
      tenantId: actor.tenantId, orderId: order.id, clientRefundId: input.clientRefundId, kind,
      provider: tender.gatewayProvider as string, amount: money(total), amountMinor, requestedByUserId: actor.actorUserId,
      request,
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

async function alertUnknownRefund(tenantId: string, attempt: GatewayRefundAttempt): Promise<void> {
  try {
    await withTenant(tenantId, async (tx) => {
      const [o] = await tx.select({ orderNumber: orders.orderNumber, branchId: orders.branchId }).from(orders).where(eq(orders.id, attempt.orderId)).limit(1);
      await notify({ tenantId }, {
        type: "system_alert", severity: "warning",
        title: `Refund outcome unknown — order #${o?.orderNumber ?? ""}`,
        body: `Paymob did not answer a ${attempt.kind} of ${attempt.amount}. ServeOS checks with Paymob automatically; until then no other refund can be made on this order. You can also check it in your Paymob dashboard and mark it resolved on the order page.`,
        entityType: "order", entityId: attempt.orderId, branchId: o?.branchId,
        targets: [{ role: "owner" }], channels: ["in_app"],
      }, tx);
    });
  } catch (e) {
    console.error(`[payments] unknown-refund alert failed for attempt ${attempt.id}`, e instanceof Error ? e.name : "error");
  }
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

// ── Refunds whose outcome at the gateway is unknown (#49 review) ────────────

/**
 * How old an `unknown` attempt must be before "Paymob shows no refund" is read
 * as "it did not happen" — a refund Paymob is still processing must not be
 * released and then sent again.
 */
export const REFUND_RESOLVE_MIN_AGE_MS = 10 * 60_000;

/** Gateway refunds on an order (or the whole store) that are not settled: `unknown`, or confirmed but not yet recorded. */
export async function listUnsettledGatewayRefunds(tenantId: string, orderId?: string): Promise<GatewayRefundAttempt[]> {
  return withTenant(tenantId, (tx) => tx.select().from(gatewayRefundAttempts)
    .where(and(
      inArray(gatewayRefundAttempts.status, ["unknown", "confirmed"]),
      ...(orderId ? [eq(gatewayRefundAttempts.orderId, orderId)] : []),
    )));
}

type Resolution = { by: "inquiry" } | { by: "owner"; userId: string; fingerprint?: AuditFingerprint };

/**
 * Settles ONE `unknown` attempt. "refunded": it becomes `confirmed` and is
 * recorded from its stored request (no gateway call). "not_refunded": it is
 * `released` — its reservation no longer blocks the order. Guarded on the
 * status, so two resolvers cannot both act.
 */
async function settleUnknown(tenantId: string, attempt: GatewayRefundAttempt, outcome: "refunded" | "not_refunded", how: Resolution): Promise<void> {
  const tender = await gatewayTender(tenantId, attempt.orderId);
  const userId = how.by === "owner" ? how.userId : null;
  const now = new Date();
  const settled = await withTenant(tenantId, async (tx) => {
    const [o] = await tx.select({ branchId: orders.branchId }).from(orders).where(eq(orders.id, attempt.orderId)).limit(1);
    const [row] = await tx.update(gatewayRefundAttempts)
      .set({ status: outcome === "refunded" ? "confirmed" : "released", resolvedByUserId: userId, resolvedAt: now, updatedAt: now })
      .where(and(eq(gatewayRefundAttempts.id, attempt.id), eq(gatewayRefundAttempts.status, "unknown")))
      .returning();
    if (!row) return null;
    await recordAuditEvent(
      { tenantId, branchId: o?.branchId ?? null, actorUserId: userId, fingerprint: how.by === "owner" ? (how.fingerprint ?? emptyFingerprint()) : emptyFingerprint() },
      {
        action: how.by === "owner" ? "payment.gateway_refund_resolved" : outcome === "refunded" ? "payment.gateway_refund_confirmed" : "payment.gateway_refund_released",
        entityType: "order", entityId: attempt.orderId,
        summary: `Gateway ${attempt.kind} ${attempt.amount} with unknown outcome: ${outcome === "refunded" ? "refunded" : "not refunded"} (${how.by === "owner" ? "marked by the owner" : "per the gateway's transaction inquiry"})`,
        metadata: { attemptId: attempt.id, kind: attempt.kind, amount: attempt.amount, outcome, resolvedBy: how.by },
        ...(how.by === "owner" ? { actorType: "user" as const } : { actorType: "system" as const }),
      },
      tx,
    );
    return { row, branchId: o?.branchId };
  });
  if (!settled) throw new GatewayRefundError("This refund is no longer waiting to be resolved.", "pending");
  if (outcome === "refunded") {
    if (!tender || !settled.branchId) throw new GatewayRefundError("This order's online payment could not be found to record the refund against.", "unrecorded");
    await recordConfirmed({ tenantId, branchId: settled.branchId, actorUserId: userId ?? attempt.requestedByUserId, permissions: [] }, settled.row, tender);
  }
}

/** Owner only (checked at the action layer): settles an `unknown` refund after checking it in the gateway's dashboard. */
export async function resolveGatewayRefundAttempt(
  actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint }, attemptId: string, outcome: "refunded" | "not_refunded",
): Promise<void> {
  const [attempt] = await withTenant(actor.tenantId, (tx) => tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.id, attemptId)).limit(1));
  if (!attempt || attempt.status !== "unknown") throw new GatewayRefundError("This refund is no longer waiting to be resolved.", "pending");
  await settleUnknown(actor.tenantId, attempt, outcome, { by: "owner", userId: actor.userId, fingerprint: actor.fingerprint });
}

/**
 * The payments worker's pass over one store's `unknown` refunds: asks the
 * gateway about the ORIGINAL payment and compares what it reports refunded
 * with what is recorded here. Refunded by this attempt's amount → recorded;
 * nothing beyond what is recorded, and old enough → released; anything else
 * (no answer, a different amount) → left for the next run or the owner.
 */
export async function settleUnknownRefunds(tenantId: string, now = new Date()): Promise<{ settled: number; pending: number }> {
  const unknown = await withTenant(tenantId, (tx) => tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.status, "unknown")).limit(25));
  if (unknown.length === 0) return { settled: 0, pending: 0 };
  const conn = await loadTenantGateway(tenantId);
  let settled = 0;
  let pending = 0;
  for (const attempt of unknown) {
    const tender = conn ? await gatewayTender(tenantId, attempt.orderId) : null;
    if (!conn || !tender || conn.config.provider !== tender.gatewayProvider) { pending++; continue; }
    const r = await conn.gateway.inquireTransaction({ processorTxnId: tender.processorTxnId as string });
    if (r.outcome !== "found") { pending++; continue; }
    const recorded = await withTenant(tenantId, (tx) => tx.select({ amount: refundPayments.amount }).from(refundPayments)
      .innerJoin(refunds, eq(refunds.id, refundPayments.refundId)).where(eq(refunds.orderId, attempt.orderId)));
    const recordedMinor = recorded.reduce((n, x) => n + toMinorUnits(x.amount), 0);
    const happened = attempt.kind === "void" ? r.txn.isVoided : r.txn.refundedAmountMinor >= recordedMinor + attempt.amountMinor;
    const didNot = attempt.kind === "void" ? !r.txn.isVoided : r.txn.refundedAmountMinor <= recordedMinor;
    const oldEnough = now.getTime() - attempt.createdAt.getTime() >= REFUND_RESOLVE_MIN_AGE_MS;
    try {
      if (happened) { await settleUnknown(tenantId, attempt, "refunded", { by: "inquiry" }); settled++; continue; }
      if (didNot && oldEnough) { await settleUnknown(tenantId, attempt, "not_refunded", { by: "inquiry" }); settled++; continue; }
    } catch (e) {
      console.error(`[payments] could not settle unknown refund ${attempt.id}`, e instanceof Error ? e.name : "error");
    }
    pending++;
  }
  return { settled, pending };
}
