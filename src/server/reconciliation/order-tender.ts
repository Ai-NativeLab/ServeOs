import { and, eq, gte, inArray, isNotNull, like, lt, sql } from "drizzle-orm";
import type { db } from "@/db/client";
import { orders } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { paymentAttempts, paymentGatewayEvents, gatewayRefundAttempts } from "@/server/payments/gateway/schema";
import type { BusinessDayWindow } from "./business-day";
import { toMinor, ties } from "./minor";
import { addTo, type ExceptionDraft, type MinorByKey } from "./types";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Layer (a): order ↔ tender integrity (design addendum §B3).
 *
 * Read-only. Scope is every order PLACED in the day plus every order with a
 * tender or refund CREATED in the day. An order's tie is judged on its current
 * state (all its tenders and refunds, its current payment status). Per-row
 * checks (change, refund tenders, duplicates, gateway leftovers) and every
 * money total look only at rows created within the day, so a break is raised
 * on the day it came into being and a day's takings never move.
 */

export type OrderTenderTotals = {
  /** Tenders created in the day: channel → tender method → minor. */
  payments: Record<string, MinorByKey>;
  /** Refund tenders created in the day: channel → refund method → minor. */
  refunds: Record<string, MinorByKey>;
  /** payments − refunds per method, all channels. */
  net: MinorByKey;
  gatewayPaymentsMinor: number;
  gatewayRefundsMinor: number;
  /** Non-cancelled orders in scope holding part of their total (deposit orders, open POS tabs). */
  balanceDue: { count: number; minor: number };
  /** Web/WhatsApp orders placed in the day, paid by status with no tender (cash on collection, offline proof). Reported, not raised. */
  paidWithoutTenderRecord: { count: number; minor: number; byMethod: MinorByKey };
  ordersChecked: number;
};

type OrderRow = typeof orders.$inferSelect;
type PaymentRow = typeof orderPayments.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;
type RefundPaymentRow = typeof refundPayments.$inferSelect;

const CANCELLED = new Set(["cancelled", "rejected"]);
const GATEWAY_METHODS = new Set(["card", "wallet"]);

function inWindow(at: Date, w: BusinessDayWindow): boolean {
  return at >= w.start && at < w.end;
}

/** An order whose payment is, by today's design, recorded as a status and never as a tender. */
function paidByStatusOnly(o: OrderRow, tenderCount: number): boolean {
  return tenderCount === 0
    && (o.channel === "web" || o.channel === "whatsapp")
    && !GATEWAY_METHODS.has(o.paymentMethod)
    && o.depositAmount === null;
}

export async function orderTenderLayer(tx: Tx, w: BusinessDayWindow): Promise<{ exceptions: ExceptionDraft[]; totals: OrderTenderTotals }> {
  const start = w.start.toISOString();
  const end = w.end.toISOString();
  const { rows: scope } = await tx.execute<{ id: string }>(sql`
    SELECT id FROM orders WHERE placed_at >= ${start}::timestamptz AND placed_at < ${end}::timestamptz
    UNION SELECT order_id FROM order_payments WHERE created_at >= ${start}::timestamptz AND created_at < ${end}::timestamptz
    UNION SELECT order_id FROM refunds WHERE created_at >= ${start}::timestamptz AND created_at < ${end}::timestamptz`);
  const orderIds = scope.map((r) => r.id);

  const orderRows = orderIds.length ? await tx.select().from(orders).where(inArray(orders.id, orderIds)) : [];
  const payRows = orderIds.length ? await tx.select().from(orderPayments).where(inArray(orderPayments.orderId, orderIds)) : [];
  const refundRows = orderIds.length ? await tx.select().from(refunds).where(inArray(refunds.orderId, orderIds)) : [];
  const refundIds = refundRows.map((r) => r.id);
  const refundPayRows = refundIds.length ? await tx.select().from(refundPayments).where(inArray(refundPayments.refundId, refundIds)) : [];

  const exceptions: ExceptionDraft[] = [];
  const totals: OrderTenderTotals = {
    payments: {}, refunds: {}, net: {}, gatewayPaymentsMinor: 0, gatewayRefundsMinor: 0,
    balanceDue: { count: 0, minor: 0 }, paidWithoutTenderRecord: { count: 0, minor: 0, byMethod: {} },
    ordersChecked: orderRows.length,
  };

  const paysByOrder = groupBy(payRows, (p) => p.orderId);
  const refundsByOrder = groupBy(refundRows, (r) => r.orderId);
  const refundPaysByRefund = groupBy(refundPayRows, (p) => p.refundId);
  const orderById = new Map(orderRows.map((o) => [o.id, o]));

  // Money totals: rows created within the day only.
  for (const p of payRows) {
    if (!inWindow(p.createdAt, w)) continue;
    const channel = orderById.get(p.orderId)?.channel ?? "unknown";
    const minor = toMinor(p.amount);
    addTo((totals.payments[channel] ??= {}), p.method, minor);
    addTo(totals.net, p.method, minor);
    if (p.gatewayProvider) totals.gatewayPaymentsMinor += minor;
  }
  for (const r of refundRows) {
    if (!inWindow(r.createdAt, w)) continue;
    const channel = orderById.get(r.orderId)?.channel ?? "unknown";
    for (const rp of refundPaysByRefund.get(r.id) ?? []) {
      const minor = toMinor(rp.amount);
      addTo((totals.refunds[channel] ??= {}), rp.method, minor);
      addTo(totals.net, rp.method, -minor);
      if (rp.gatewayProvider) totals.gatewayRefundsMinor += minor;
    }
  }

  for (const o of orderRows) {
    checkOrder(o, paysByOrder.get(o.id) ?? [], refundsByOrder.get(o.id) ?? [], refundPaysByRefund, w, exceptions, totals);
  }

  // Per-row checks on rows created in the day.
  for (const p of payRows) {
    if (!inWindow(p.createdAt, w) || p.method !== "cash" || p.tenderedAmount === null) continue;
    const received = toMinor(p.tenderedAmount) - toMinor(p.changeAmount);
    const amount = toMinor(p.amount);
    if (!ties(received, amount)) {
      exceptions.push({
        layer: "order_tender", type: "change_mismatch", orderId: p.orderId, orderPaymentId: p.id,
        amountMinor: received - amount, expectedMinor: amount, actualMinor: received,
        detail: { tendered: p.tenderedAmount, change: p.changeAmount, amount: p.amount },
      });
    }
  }
  for (const r of refundRows) {
    if (!inWindow(r.createdAt, w)) continue;
    const header = toMinor(r.totalAmount);
    const tendered = sum(refundPaysByRefund.get(r.id) ?? [], (p) => toMinor(p.amount));
    if (!ties(tendered, header)) {
      exceptions.push({
        layer: "order_tender", type: "refund_tender_mismatch", orderId: r.orderId, refundId: r.id, shiftId: r.shiftId,
        amountMinor: tendered - header, expectedMinor: header, actualMinor: tendered, detail: { refundTotal: r.totalAmount },
      });
    }
  }

  exceptions.push(...await duplicateChecks(tx, w));
  exceptions.push(...await gatewayLeftovers(tx, w));
  return { exceptions, totals };
}

function checkOrder(
  o: OrderRow, pays: PaymentRow[], orderRefunds: RefundRow[], refundPaysByRefund: Map<string, RefundPaymentRow[]>,
  w: BusinessDayWindow, out: ExceptionDraft[], totals: OrderTenderTotals,
): void {
  const total = toMinor(o.total);
  const deposit = o.depositAmount === null ? null : toMinor(o.depositAmount);
  const paid = sum(pays, (p) => toMinor(p.amount));
  const refundPays = orderRefunds.flatMap((r) => refundPaysByRefund.get(r.id) ?? []);
  const refunded = sum(refundPays, (p) => toMinor(p.amount));
  const statusOnly = paidByStatusOnly(o, pays.length)
    && (o.paymentStatus === "paid" || o.paymentStatus === "refunded" || o.paymentStatus === "partially_refunded");
  const base = { layer: "order_tender" as const, orderId: o.id };
  const ctx = { orderNumber: o.orderNumber, channel: o.channel, paymentStatus: o.paymentStatus, status: o.status };

  if (statusOnly && inWindow(o.placedAt, w)) {
    totals.paidWithoutTenderRecord.count += 1;
    totals.paidWithoutTenderRecord.minor += total;
    addTo(totals.paidWithoutTenderRecord.byMethod, o.paymentMethod, total);
  }
  // What the order can have refunded against: its tenders, or (paid by status) its total.
  const paidBasis = statusOnly ? total : paid;

  if (refunded > paidBasis + 1) {
    out.push({ ...base, type: "over_refunded", amountMinor: paidBasis - refunded, expectedMinor: paidBasis, actualMinor: refunded, detail: ctx });
  } else if (!statusOnly) {
    // Each kind of money goes back the way it came (deposits design §5).
    const gatewayPaid = sum(pays.filter((p) => p.gatewayProvider), (p) => toMinor(p.amount));
    const gatewayBack = sum(refundPays.filter((p) => p.gatewayProvider), (p) => toMinor(p.amount));
    const handPaid = paid - gatewayPaid;
    const handBack = refunded - gatewayBack;
    if (gatewayBack > gatewayPaid + 1) {
      out.push({ ...base, type: "refund_source_exceeds_paid", amountMinor: gatewayPaid - gatewayBack, expectedMinor: gatewayPaid, actualMinor: gatewayBack, detail: { ...ctx, source: "gateway", key: "gateway" } });
    }
    if (handBack > handPaid + 1) {
      out.push({ ...base, type: "refund_source_exceeds_paid", amountMinor: handPaid - handBack, expectedMinor: handPaid, actualMinor: handBack, detail: { ...ctx, source: "in_person", key: "in_person" } });
    }
  }

  if (CANCELLED.has(o.status)) {
    const held = paid - refunded;
    if (held > 1) {
      out.push({ ...base, type: "refund_due_on_cancelled", amountMinor: held, expectedMinor: 0, actualMinor: held, detail: ctx });
    }
    return;
  }

  switch (o.paymentStatus) {
    case "unpaid":
    case "pending_verification":
      if (paid > 0) out.push({ ...base, type: "payment_status_mismatch", amountMinor: paid, expectedMinor: 0, actualMinor: paid, detail: ctx });
      return;
    case "partially_paid": {
      if (paid >= total - 1) {
        // Everything is in: the status should read paid.
        out.push({ ...base, type: "partial_payment_invalid", amountMinor: paid - total, expectedMinor: total, actualMinor: paid, detail: { ...ctx, key: "fully_paid" } });
        return;
      }
      const tooLittle = deposit === null ? paid <= 0 : paid < deposit - 1;
      if (tooLittle) {
        // Nothing in, or less than the deposit that made it partially paid.
        out.push({ ...base, type: "partial_payment_invalid", amountMinor: paid - (deposit ?? 0), expectedMinor: deposit, actualMinor: paid, detail: { ...ctx, deposit: o.depositAmount, key: "below_deposit" } });
        return;
      }
      totals.balanceDue.count += 1;
      totals.balanceDue.minor += total - paid;
      if (o.status === "completed") {
        out.push({ ...base, type: "completed_with_balance_due", amountMinor: paid - total, expectedMinor: total, actualMinor: paid, detail: ctx });
      }
      return;
    }
    case "paid":
    case "refunded":
    case "partially_refunded": {
      if (statusOnly) return;
      if (paid === 0) {
        out.push({ ...base, type: "paid_without_tender", amountMinor: -total, expectedMinor: total, actualMinor: 0, detail: { ...ctx, paymentMethod: o.paymentMethod } });
        return;
      }
      if (!ties(paid, total)) {
        out.push({ ...base, type: paid < total ? "underpaid" : "overpaid", amountMinor: paid - total, expectedMinor: total, actualMinor: paid, detail: ctx });
      }
      if (o.paymentStatus === "refunded" && paid - refunded > 1) {
        out.push({ ...base, type: "payment_status_mismatch", amountMinor: paid - refunded, expectedMinor: 0, actualMinor: paid - refunded, detail: { ...ctx, key: "refunded_but_held" } });
      }
      return;
    }
  }
}

/**
 * The same client payment id or processor transaction id on two rows. Raised
 * on the day the LATER row was created — the day the duplicate came to be.
 */
async function duplicateChecks(tx: Tx, w: BusinessDayWindow): Promise<ExceptionDraft[]> {
  const out: ExceptionDraft[] = [];
  const todayClientIds = tx.select({ id: orderPayments.clientPaymentId }).from(orderPayments)
    .where(and(gte(orderPayments.createdAt, w.start), lt(orderPayments.createdAt, w.end)));
  const clientRows = await tx.select().from(orderPayments)
    .where(and(inArray(orderPayments.clientPaymentId, todayClientIds), lt(orderPayments.createdAt, w.end)));
  for (const [key, group] of groupBy(clientRows, (p) => p.clientPaymentId)) {
    if (group.length < 2) continue;
    const dup = tenderDuplicate("duplicate_client_payment_id", group, w, { clientPaymentId: key });
    if (dup) out.push(dup);
  }

  const todayTxnIds = tx.select({ id: orderPayments.processorTxnId }).from(orderPayments)
    .where(and(gte(orderPayments.createdAt, w.start), lt(orderPayments.createdAt, w.end), isNotNull(orderPayments.processorTxnId)));
  const txnRows = await tx.select().from(orderPayments)
    .where(and(inArray(orderPayments.processorTxnId, todayTxnIds), lt(orderPayments.createdAt, w.end)));
  for (const [key, group] of groupBy(txnRows, (p) => p.processorTxnId ?? "")) {
    if (group.length < 2) continue;
    const dup = tenderDuplicate("duplicate_processor_txn_id", group, w, { processorTxnId: key });
    if (dup) out.push(dup);
  }

  const todayRefundTxnIds = tx.select({ id: refundPayments.processorTxnId }).from(refundPayments)
    .where(and(gte(refundPayments.createdAt, w.start), lt(refundPayments.createdAt, w.end), isNotNull(refundPayments.processorTxnId)));
  const refundTxnRows = await tx.select({ p: refundPayments, orderId: refunds.orderId }).from(refundPayments)
    .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
    .where(and(inArray(refundPayments.processorTxnId, todayRefundTxnIds), lt(refundPayments.createdAt, w.end)));
  for (const [key, group] of groupBy(refundTxnRows, (r) => r.p.processorTxnId ?? "")) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.p.createdAt.getTime() - b.p.createdAt.getTime() || a.p.id.localeCompare(b.p.id));
    if (!inWindow(sorted[sorted.length - 1].p.createdAt, w)) continue;
    out.push({
      layer: "order_tender", type: "duplicate_refund_processor_txn_id", orderId: sorted[0].orderId, refundId: sorted[0].p.refundId,
      amountMinor: -sum(sorted.slice(1), (r) => toMinor(r.p.amount)),
      detail: { processorTxnId: key, key, refundPaymentIds: sorted.map((r) => r.p.id), refundIds: sorted.map((r) => r.p.refundId) },
    });
  }
  return out;
}

function tenderDuplicate(type: string, group: PaymentRow[], w: BusinessDayWindow, detail: Record<string, string>): ExceptionDraft | null {
  const sorted = [...group].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const latest = sorted[sorted.length - 1];
  // Raised only on the day the later row appeared: if the row found in this
  // day is the earlier one, the break belongs to a later day.
  if (!inWindow(latest.createdAt, w)) return null;
  return {
    layer: "order_tender", type, orderId: sorted[0].orderId, orderPaymentId: sorted[0].id,
    amountMinor: sum(sorted.slice(1), (p) => toMinor(p.amount)),
    detail: { ...detail, key: Object.values(detail)[0], orderPaymentIds: sorted.map((p) => p.id), orderIds: sorted.map((p) => p.orderId) },
  };
}

/** Money the gateway moved that never became a tender or a recorded refund. */
async function gatewayLeftovers(tx: Tx, w: BusinessDayWindow): Promise<ExceptionDraft[]> {
  const out: ExceptionDraft[] = [];
  const attempts = await tx.select().from(paymentAttempts).where(and(
    eq(paymentAttempts.status, "succeeded"), isNotNull(paymentAttempts.processorTxnId),
    gte(paymentAttempts.updatedAt, w.start), lt(paymentAttempts.updatedAt, w.end)));
  if (attempts.length) {
    const tendered = new Set((await tx.select({ id: orderPayments.processorTxnId }).from(orderPayments)
      .where(inArray(orderPayments.processorTxnId, attempts.map((a) => a.processorTxnId!)))).map((r) => r.id));
    for (const a of attempts) {
      if (tendered.has(a.processorTxnId)) continue;
      out.push({
        layer: "order_tender", type: "orphan_gateway_payment", orderId: a.orderId, amountMinor: a.amountMinor,
        detail: { paymentAttemptId: a.id, processorTxnId: a.processorTxnId, provider: a.provider, key: a.id },
      });
    }
  }

  const flagged = await tx.select().from(paymentGatewayEvents).where(and(
    like(paymentGatewayEvents.outcome, "flagged:%"), gte(paymentGatewayEvents.createdAt, w.start), lt(paymentGatewayEvents.createdAt, w.end)));
  for (const ev of flagged) {
    out.push({
      layer: "order_tender", type: "gateway_flagged_payment", orderId: ev.orderId, amountMinor: callbackAmountMinor(ev.rawPayload),
      detail: { eventId: ev.id, outcome: ev.outcome, processorTxnId: ev.processorTxnId, provider: ev.provider, key: ev.id },
    });
  }

  const refundsInFlight = await tx.select().from(gatewayRefundAttempts).where(and(
    inArray(gatewayRefundAttempts.status, ["unknown", "confirmed"]),
    gte(gatewayRefundAttempts.createdAt, w.start), lt(gatewayRefundAttempts.createdAt, w.end)));
  for (const r of refundsInFlight) {
    out.push({
      layer: "order_tender", type: "gateway_refund_unrecorded", orderId: r.orderId, amountMinor: -r.amountMinor,
      detail: { gatewayRefundAttemptId: r.id, status: r.status, kind: r.kind, provider: r.provider, key: r.id },
    });
  }
  return out;
}

function callbackAmountMinor(raw: unknown): number {
  const obj = (raw as { body?: { obj?: { amount_cents?: unknown } } } | null)?.body?.obj;
  const cents = obj?.amount_cents;
  return typeof cents === "number" && Number.isSafeInteger(cents) ? cents : 0;
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r); else m.set(k, [r]);
  }
  return m;
}

function sum<T>(rows: T[], f: (r: T) => number): number {
  return rows.reduce((n, r) => n + f(r), 0);
}
