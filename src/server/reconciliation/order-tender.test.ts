import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { paymentAttempts, paymentGatewayEvents, gatewayRefundAttempts } from "@/server/payments/gateway/schema";
import { businessDayWindow } from "./business-day";
import { orderTenderLayer } from "./order-tender";
import { cairo, seedOrder, seedPayment, seedRefund, seedReconTenant, type ReconSeed } from "./test-support";

const DAY = "2026-12-01";

async function layerA(s: ReconSeed, day = DAY) {
  return withTenant(s.tenantId, async (tx) => orderTenderLayer(tx, await businessDayWindow(tx, day, s.timeZone)));
}

const types = (r: Awaited<ReturnType<typeof layerA>>) => r.exceptions.map((e) => e.type).sort();

describe("layer (a) — order ↔ tender integrity", () => {
  it("worked example: a deposit paid online and the balance paid in cash at the till ties, by channel and method", async () => {
    const s = await seedReconTenant();
    // Total 136.80, 20% deposit 27.00 paid through Paymob, balance 109.80 in cash
    // at the till: 120.00 handed over, 10.20 change.
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-1", createdAt: cairo("2026-12-01T09:05:00") });
    await seedPayment(s, { orderId: o.id, method: "cash", amount: "109.80", tendered: "120.00", change: "10.20", createdAt: cairo("2026-12-01T18:00:00") });

    const r = await layerA(s);
    expect(r.exceptions).toEqual([]);
    expect(r.totals.payments).toEqual({ web: { card: 2700, cash: 10980 } });
    expect(r.totals.gatewayPaymentsMinor).toBe(2700);
    expect(r.totals.net).toEqual({ card: 2700, cash: 10980 });
    expect(r.totals.ordersChecked).toBe(1);
  });

  it("a deposit order with only the deposit in is a recorded balance due, not an exception", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", status: "confirmed", paymentStatus: "partially_paid", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-2", createdAt: cairo("2026-12-01T09:05:00") });

    const r = await layerA(s);
    expect(r.exceptions).toEqual([]);
    expect(r.totals.balanceDue).toEqual({ count: 1, minor: 10980 });
  });

  it("refuses a deposit order completed with a balance still due, or holding less than its deposit", async () => {
    const s = await seedReconTenant();
    const done = await seedOrder(s, { channel: "web", paymentMethod: "card", status: "completed", paymentStatus: "partially_paid", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: done.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-3", createdAt: cairo("2026-12-01T09:05:00") });
    const short = await seedOrder(s, { channel: "web", paymentMethod: "card", status: "confirmed", paymentStatus: "partially_paid", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: short.id, method: "card", amount: "20.00", gatewayProvider: "paymob", processorTxnId: "pm-4", createdAt: cairo("2026-12-01T09:05:00") });

    const r = await layerA(s);
    const completed = r.exceptions.find((e) => e.type === "completed_with_balance_due")!;
    expect(completed).toMatchObject({ orderId: done.id, amountMinor: -10980, expectedMinor: 13680, actualMinor: 2700 });
    const partial = r.exceptions.find((e) => e.type === "partial_payment_invalid")!;
    expect(partial).toMatchObject({ orderId: short.id, amountMinor: -700, expectedMinor: 2700, actualMinor: 2000 });
  });

  it("worked example: a refund split by source — online deposit back through the gateway, balance back in cash — ties", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", paymentStatus: "refunded", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-5", createdAt: cairo("2026-12-01T09:05:00") });
    await seedPayment(s, { orderId: o.id, method: "cash", amount: "109.80", createdAt: cairo("2026-12-01T12:00:00") });
    await seedRefund(s, { orderId: o.id, total: "27.00", createdAt: cairo("2026-12-01T15:00:00"), payments: [{ method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-5-r" }] });
    await seedRefund(s, { orderId: o.id, total: "109.80", createdAt: cairo("2026-12-01T15:01:00"), payments: [{ method: "cash", amount: "109.80" }] });

    const r = await layerA(s);
    expect(r.exceptions).toEqual([]);
    expect(r.totals.refunds).toEqual({ web: { card: 2700, cash: 10980 } });
    expect(r.totals.gatewayRefundsMinor).toBe(2700);
    expect(r.totals.net).toEqual({ card: 0, cash: 0 });
  });

  it("a gateway refund larger than what came through the gateway is a source break, even when the order total covers it", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", paymentStatus: "partially_refunded", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-6", createdAt: cairo("2026-12-01T09:05:00") });
    await seedPayment(s, { orderId: o.id, method: "cash", amount: "109.80", createdAt: cairo("2026-12-01T12:00:00") });
    const { refund } = await seedRefund(s, { orderId: o.id, total: "50.00", createdAt: cairo("2026-12-01T15:00:00"), payments: [{ method: "card", amount: "50.00", gatewayProvider: "paymob", processorTxnId: "pm-6-r" }] });

    const r = await layerA(s);
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({
      type: "refund_source_exceeds_paid", orderId: o.id, amountMinor: -2300, expectedMinor: 2700, actualMinor: 5000,
      detail: expect.objectContaining({ source: "gateway" }),
    });
    void refund;
  });

  it("flags underpaid and overpaid POS sales with the signed difference", async () => {
    const s = await seedReconTenant();
    const under = await seedOrder(s, { total: "100.00", placedAt: cairo("2026-12-01T10:00:00") });
    await seedPayment(s, { orderId: under.id, amount: "80.00", createdAt: cairo("2026-12-01T10:00:00") });
    const over = await seedOrder(s, { total: "100.00", placedAt: cairo("2026-12-01T11:00:00") });
    await seedPayment(s, { orderId: over.id, amount: "100.00", createdAt: cairo("2026-12-01T11:00:00") });
    await seedPayment(s, { orderId: over.id, amount: "100.00", createdAt: cairo("2026-12-01T11:00:01") });

    const r = await layerA(s);
    expect(r.exceptions.find((e) => e.orderId === under.id)).toMatchObject({ type: "underpaid", amountMinor: -2000, expectedMinor: 10000, actualMinor: 8000 });
    expect(r.exceptions.find((e) => e.orderId === over.id)).toMatchObject({ type: "overpaid", amountMinor: 10000 });
  });

  it("a ±1 piastre difference is a tie, 2 piastres is not", async () => {
    const s = await seedReconTenant();
    const a = await seedOrder(s, { total: "10.01", placedAt: cairo("2026-12-01T10:00:00") });
    await seedPayment(s, { orderId: a.id, amount: "10.00", createdAt: cairo("2026-12-01T10:00:00") });
    const b = await seedOrder(s, { total: "10.02", placedAt: cairo("2026-12-01T10:00:00") });
    await seedPayment(s, { orderId: b.id, amount: "10.00", createdAt: cairo("2026-12-01T10:00:00") });
    expect((await layerA(s)).exceptions.map((e) => [e.type, e.orderId])).toEqual([["underpaid", b.id]]);
  });

  it("a paid POS sale with no tender is a break; a web cash order paid by status only is reported, not raised", async () => {
    const s = await seedReconTenant();
    const pos = await seedOrder(s, { total: "50.00", placedAt: cairo("2026-12-01T10:00:00") });
    const card = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "70.00", placedAt: cairo("2026-12-01T10:00:00") });
    await seedOrder(s, { channel: "web", paymentMethod: "cash", total: "50.00", placedAt: cairo("2026-12-01T10:00:00") });
    await seedOrder(s, { channel: "web", paymentMethod: "instapay", total: "20.00", placedAt: cairo("2026-12-01T10:00:00") });

    const r = await layerA(s);
    expect(r.exceptions.map((e) => [e.type, e.orderId, e.amountMinor]).sort()).toEqual([
      ["paid_without_tender", card.id, -7000],
      ["paid_without_tender", pos.id, -5000],
    ].sort());
    expect(r.totals.paidWithoutTenderRecord).toEqual({ count: 2, minor: 7000, byMethod: { cash: 5000, instapay: 2000 } });
  });

  it("checks tendered − change against the tender amount", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { total: "95.00", placedAt: cairo("2026-12-01T10:00:00") });
    const p = await seedPayment(s, { orderId: o.id, amount: "95.00", tendered: "100.00", change: "10.00", createdAt: cairo("2026-12-01T10:00:00") });
    const r = await layerA(s);
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({ type: "change_mismatch", orderPaymentId: p.id, amountMinor: -500, expectedMinor: 9500, actualMinor: 9000 });
  });

  it("flags a refund whose tenders do not add up to it, and refunds beyond what was paid", async () => {
    const s = await seedReconTenant();
    const a = await seedOrder(s, { total: "100.00", paymentStatus: "partially_refunded", placedAt: cairo("2026-12-01T10:00:00") });
    await seedPayment(s, { orderId: a.id, amount: "100.00", createdAt: cairo("2026-12-01T10:00:00") });
    const { refund } = await seedRefund(s, { orderId: a.id, total: "30.00", createdAt: cairo("2026-12-01T11:00:00"), payments: [{ method: "cash", amount: "20.00" }] });
    const b = await seedOrder(s, { total: "50.00", paymentStatus: "refunded", placedAt: cairo("2026-12-01T10:00:00") });
    await seedPayment(s, { orderId: b.id, amount: "50.00", createdAt: cairo("2026-12-01T10:00:00") });
    await seedRefund(s, { orderId: b.id, total: "60.00", createdAt: cairo("2026-12-01T11:00:00"), payments: [{ method: "cash", amount: "60.00" }] });

    const r = await layerA(s);
    expect(r.exceptions.find((e) => e.type === "refund_tender_mismatch")).toMatchObject({ refundId: refund.id, orderId: a.id, amountMinor: -1000, expectedMinor: 3000, actualMinor: 2000 });
    expect(r.exceptions.find((e) => e.type === "over_refunded")).toMatchObject({ orderId: b.id, amountMinor: -1000, expectedMinor: 5000, actualMinor: 6000 });
  });

  it("money still held on a cancelled order is a refund due", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", status: "cancelled", paymentStatus: "partially_paid", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-7", createdAt: cairo("2026-12-01T09:05:00") });
    const r = await layerA(s);
    expect(r.exceptions).toEqual([expect.objectContaining({ type: "refund_due_on_cancelled", orderId: o.id, amountMinor: 2700 })]);
  });

  it("an unpaid order holding a tender is a status mismatch", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", status: "pending", paymentStatus: "unpaid", total: "40.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, amount: "40.00", createdAt: cairo("2026-12-01T09:05:00") });
    expect(types(await layerA(s))).toEqual(["payment_status_mismatch"]);
  });

  it("worked example: a duplicate processor id — two tenders carrying the same Paymob transaction — is one break", async () => {
    const s = await seedReconTenant();
    const a = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "70.00", placedAt: cairo("2026-12-01T09:00:00") });
    const pa = await seedPayment(s, { orderId: a.id, method: "card", amount: "70.00", gatewayProvider: "paymob", processorTxnId: "pm-dup", createdAt: cairo("2026-12-01T09:05:00") });
    // The unique index is on (gateway_provider, processor_txn_id): a row with
    // the provider missing slips past it. Reconciliation does not.
    const b = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "70.00", placedAt: cairo("2026-12-01T09:10:00") });
    const pb = await seedPayment(s, { orderId: b.id, method: "card", amount: "70.00", gatewayProvider: null, processorTxnId: "pm-dup", createdAt: cairo("2026-12-01T09:15:00") });

    const r = await layerA(s);
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({
      type: "duplicate_processor_txn_id", orderPaymentId: pa.id, amountMinor: 7000,
      detail: expect.objectContaining({ processorTxnId: "pm-dup", orderPaymentIds: [pa.id, pb.id], orderIds: [a.id, b.id] }),
    });
  });

  it("flags a clientPaymentId used on two tenders, and a refund processor id recorded twice", async () => {
    const s = await seedReconTenant();
    const a = await seedOrder(s, { total: "10.00", placedAt: cairo("2026-12-01T09:00:00") });
    const b = await seedOrder(s, { total: "10.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: a.id, amount: "10.00", clientPaymentId: "cp-1", createdAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: b.id, amount: "10.00", clientPaymentId: "cp-1", createdAt: cairo("2026-12-01T09:00:00") });
    const c = await seedOrder(s, { channel: "web", paymentMethod: "card", paymentStatus: "refunded", total: "30.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: c.id, method: "card", amount: "30.00", gatewayProvider: "paymob", processorTxnId: "pm-c", createdAt: cairo("2026-12-01T09:00:00") });
    await seedRefund(s, { orderId: c.id, total: "15.00", createdAt: cairo("2026-12-01T10:00:00"), payments: [{ method: "card", amount: "15.00", gatewayProvider: "paymob", processorTxnId: "pm-c-r" }] });
    await seedRefund(s, { orderId: c.id, total: "15.00", createdAt: cairo("2026-12-01T10:00:00"), payments: [{ method: "card", amount: "15.00", gatewayProvider: "paymob", processorTxnId: "pm-c-r" }] });

    const r = await layerA(s);
    expect(types(r)).toEqual(["duplicate_client_payment_id", "duplicate_refund_processor_txn_id"]);
    expect(r.exceptions.find((e) => e.type === "duplicate_client_payment_id")).toMatchObject({ amountMinor: 1000, detail: expect.objectContaining({ clientPaymentId: "cp-1" }) });
    expect(r.exceptions.find((e) => e.type === "duplicate_refund_processor_txn_id")).toMatchObject({ amountMinor: -1500 });
  });

  it("finds gateway money that never became a tender: a succeeded attempt, a flagged callback, an unrecorded refund", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", status: "cancelled", paymentStatus: "unpaid", total: "70.00", placedAt: cairo("2026-12-01T09:00:00") });
    const at = cairo("2026-12-01T09:30:00");
    const ids = await withTenant(s.tenantId, async (tx) => {
      const [att] = await tx.insert(paymentAttempts).values({
        tenantId: s.tenantId, orderId: o.id, provider: "paymob", method: "card", amount: "70.00", amountMinor: 7000, currency: "EGP",
        gatewayOrderId: "go-1", payerEmail: "p@example.com", status: "succeeded", processorTxnId: "pm-orphan", createdAt: at, updatedAt: at,
      }).returning();
      const [ev] = await tx.insert(paymentGatewayEvents).values({
        tenantId: s.tenantId, provider: "paymob", eventKey: "pm-late:x", processorTxnId: "pm-late", orderId: o.id, kind: "payment",
        signatureValid: true, outcome: "flagged:paid_after_cancel", rawPayload: { body: { obj: { amount_cents: 7000 } } }, createdAt: at,
      }).returning();
      const [ref] = await tx.insert(gatewayRefundAttempts).values({
        tenantId: s.tenantId, orderId: o.id, clientRefundId: "gr-1", kind: "refund", provider: "paymob", amount: "70.00", amountMinor: 7000,
        status: "unknown", requestedByUserId: s.userId, createdAt: at,
      }).returning();
      return { att: att.id, ev: ev.id, ref: ref.id };
    });

    const r = await layerA(s);
    expect(r.exceptions.find((e) => e.type === "orphan_gateway_payment")).toMatchObject({ orderId: o.id, amountMinor: 7000, detail: expect.objectContaining({ paymentAttemptId: ids.att, processorTxnId: "pm-orphan" }) });
    expect(r.exceptions.find((e) => e.type === "gateway_flagged_payment")).toMatchObject({ orderId: o.id, amountMinor: 7000, detail: expect.objectContaining({ eventId: ids.ev, outcome: "flagged:paid_after_cancel" }) });
    expect(r.exceptions.find((e) => e.type === "gateway_refund_unrecorded")).toMatchObject({ orderId: o.id, amountMinor: -7000, detail: expect.objectContaining({ gatewayRefundAttemptId: ids.ref, status: "unknown" }) });
  });

  it("buckets by the tenant's day: 23:30 Cairo is that day, 00:30 the next is not, and later money is not counted early", async () => {
    const s = await seedReconTenant();
    const late = await seedOrder(s, { total: "100.00", placedAt: cairo("2026-12-01T23:30:00") });
    await seedPayment(s, { orderId: late.id, amount: "80.00", createdAt: cairo("2026-12-01T23:30:00") });
    // 00:30 Cairo on the 2nd is still the 1st in UTC (22:30Z).
    const next = await seedOrder(s, { total: "100.00", placedAt: cairo("2026-12-02T00:30:00") });
    await seedPayment(s, { orderId: next.id, amount: "70.00", createdAt: cairo("2026-12-02T00:30:00") });

    expect((await layerA(s, "2026-12-01")).exceptions.map((e) => e.orderId)).toEqual([late.id]);
    expect((await layerA(s, "2026-12-02")).exceptions.map((e) => e.orderId)).toEqual([next.id]);

    // A balance taken the next day: the order ties on both days (its tie uses
    // its current state — payment status has no history), but each day's
    // money totals count only the money taken that day.
    const s2 = await seedReconTenant();
    const dep = await seedOrder(s2, { channel: "web", paymentMethod: "card", paymentStatus: "paid", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s2, { orderId: dep.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-8", createdAt: cairo("2026-12-01T09:05:00") });
    await seedPayment(s2, { orderId: dep.id, method: "cash", amount: "109.80", createdAt: cairo("2026-12-02T10:00:00") });
    const day1 = await layerA(s2, "2026-12-01");
    const day2 = await layerA(s2, "2026-12-02");
    expect(day1.exceptions).toEqual([]);
    expect(day2.exceptions).toEqual([]);
    expect(day1.totals.payments).toEqual({ web: { card: 2700 } });
    expect(day2.totals.payments).toEqual({ web: { cash: 10980 } });
    expect(day2.totals.ordersChecked).toBe(1);
  });
});
