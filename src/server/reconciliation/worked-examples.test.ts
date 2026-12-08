import { describe, it, expect, afterEach } from "vitest";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { refundOrder } from "@/server/payments/gateway/refunds";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import { FakeGateway } from "@/server/payments/gateway";
import { cardDepositOrder, seedDepositStore, tillWithOpenShift, type DepositSeed } from "@/server/payments/deposits/test-support";
import { addTender } from "@/server/pos/record-sale";
import { closeShift, findOpenShift } from "@/server/pos/shifts";
import { closeRun, getRun, resolveException, runDailyClose, verifyRunDigest } from "./daily-close";
import { localDate } from "./business-day";
import { cairo, seedOrder, seedPayment, seedReconTenant, seedShift } from "./test-support";

/**
 * The brief's five worked examples, end to end through the daily close. The
 * first two drive the REAL payment paths (Paymob webhook through a scripted
 * transport, the till's addTender and closeShift, the gateway refund path), so
 * they prove reconciliation reads exactly what the system writes. The other
 * three use exact fixtures on a past day.
 */

afterEach(() => setGatewayTransportForTests(null));

const DAY = "2026-12-01";
const AFTER = new Date("2026-12-02T06:00:00Z");

async function paidDeposit(s: DepositSeed): Promise<string> {
  const { orderId, attempt } = await cardDepositOrder(s);
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
  expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "applied" });
  return orderId;
}

const today = (tz = "Africa/Cairo") => localDate(new Date(), tz);

describe("worked examples", () => {
  it("1. an order paid partly by deposit online and partly in cash at the till ties out, drawer included", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDeposit(s); // 27.00 through Paymob
    const till = await tillWithOpenShift(s); // float 200.00
    // The balance at the counter: 120.00 handed over, 10.20 change.
    await addTender(till, orderId, { method: "cash", amount: 109.8, tenderedAmount: 120, clientPaymentId: "bal-cash" });
    const shift = (await findOpenShift(s.tenantId, till.deviceId))!;
    await closeShift(till, shift.id, { count: { countedTotal: 309.8 } });

    const { run, exceptions } = await runDailyClose({ tenantId: s.tenantId, userId: s.ownerId, permissions: ROLE_PERMISSIONS.owner }, today(), { gateway: null });
    expect(exceptions).toEqual([]);
    const totals = run.totals as { orderTender: { payments: unknown; gatewayPaymentsMinor: number }; cashDrawer: { shifts: unknown[] } };
    expect(totals.orderTender.payments).toEqual({ web: { card: 2700, cash: 10980 } });
    expect(totals.orderTender.gatewayPaymentsMinor).toBe(2700);
    expect(totals.cashDrawer.shifts).toEqual([expect.objectContaining({ openingFloatMinor: 20000, cashTendersMinor: 10980, expectedMinor: 30980, countedMinor: 30980, varianceMinor: 0 })]);
    expect(run.layerStatus).toMatchObject({ order_tender: "balanced", cash_drawer: "balanced" });
  });

  it("2. a refund split by source — the online deposit back through Paymob, the cash balance out of the drawer — ties out", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDeposit(s);
    const till = await tillWithOpenShift(s);
    await addTender(till, orderId, { method: "cash", amount: 109.8, clientPaymentId: "bal-cash" });
    const shift = (await findOpenShift(s.tenantId, till.deviceId))!;
    const actor = { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner };
    const base = { kind: "full" as const, lines: [], reasonCode: "other" as const };
    await refundOrder(actor, { ...base, orderId, payments: [{ method: "card", amount: 27 }], source: "online", clientRefundId: "r-online" });
    await refundOrder(actor, { ...base, orderId, payments: [{ method: "cash", amount: 109.8 }], source: "in_person", clientRefundId: "r-cash", shiftId: shift.id });
    // The cash came in and went out again: the drawer holds its float.
    await closeShift(till, shift.id, { count: { countedTotal: 200 } });

    const { run, exceptions } = await runDailyClose({ tenantId: s.tenantId, userId: s.ownerId, permissions: ROLE_PERMISSIONS.owner }, today(), { gateway: null });
    expect(exceptions).toEqual([]);
    const totals = run.totals as { orderTender: { refunds: unknown; net: unknown; gatewayRefundsMinor: number }; cashDrawer: { shifts: { cashRefundsMinor: number; expectedMinor: number; varianceMinor: number; posExpectedMinor: number | null }[] } };
    expect(totals.orderTender.refunds).toEqual({ web: { card: 2700, cash: 10980 } });
    expect(totals.orderTender.gatewayRefundsMinor).toBe(2700);
    expect(totals.orderTender.net).toEqual({ card: 0, cash: 0 });
    // Reconciliation takes the cash refund out of the drawer; the till's own
    // close did not (it passes cashRefunds 0) and expected 309.80.
    expect(totals.cashDrawer.shifts[0]).toMatchObject({ cashRefundsMinor: 10980, expectedMinor: 20000, varianceMinor: 0, posExpectedMinor: 30980 });
  });

  it("3. a drawer short by 20 is one exception; resolved with a note, the day closes and is anchored", async () => {
    const s = await seedReconTenant();
    const shift = await seedShift(s, {
      openingFloat: "200.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T20:00:00"), counted: "430.00",
      movements: [{ type: "safe_drop", amount: "-100.00", at: cairo("2026-12-01T14:00:00") }],
    });
    for (const [i, amount] of ["150.00", "200.00"].entries()) {
      const o = await seedOrder(s, { total: amount, placedAt: cairo(`2026-12-01T1${i}:00:00`) });
      await seedPayment(s, { orderId: o.id, amount, shiftId: shift.id, createdAt: cairo(`2026-12-01T1${i}:00:00`) });
    }
    const owner = { tenantId: s.tenantId, userId: s.userId, permissions: ROLE_PERMISSIONS.owner };
    const { run, exceptions } = await runDailyClose(owner, DAY, { gateway: null, now: AFTER });
    // 200 + 150 + 200 − 100 = 450 expected, 430 counted.
    expect(exceptions.map((e) => [e.type, e.shiftId, e.expectedMinor, e.actualMinor, e.amountMinor])).toEqual([["cash_variance", shift.id, 45000, 43000, -2000]]);
    await resolveException(owner, exceptions[0].id, "Short 20 — counted twice, cashier signed the shortage slip");
    const closed = await closeRun(owner, run.id, { now: AFTER });
    expect(closed.status).toBe("closed");
    expect(await verifyRunDigest(s.tenantId, run.id)).toEqual({ ok: true, problems: [] });
  });

  it("4. a settlement line with a fee matches its online payment and the fee is reported", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "250.00", placedAt: cairo("2026-11-30T12:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "250.00", gatewayProvider: "fake", processorTxnId: "fk-250", createdAt: cairo("2026-11-30T12:01:00") });
    // Gross 250.00, fee 2.75% + 3.00 = 9.88, net 240.12 into the bank on the 1st.
    const gateway = new FakeGateway({ settlement: [{ externalBatchId: "PO-1201", payoutDate: DAY, currency: "EGP", reportedNetMinor: 24012, lines: [{ processorTxnId: "fk-250", grossMinor: 25000, feeMinor: 988, netMinor: 24012 }] }] });
    const { run, exceptions } = await runDailyClose({ tenantId: s.tenantId, userId: s.userId, permissions: ROLE_PERMISSIONS.owner }, DAY, { gateway, now: AFTER });
    expect(exceptions).toEqual([]);
    expect(run).toMatchObject({ matchedLines: 1, unmatchedLines: 0, feesMinor: 988, layerStatus: expect.objectContaining({ settlement: "balanced" }) });
    const totals = run.totals as { settlement: { grossMinor: number; netMinor: number } };
    expect(totals.settlement).toMatchObject({ grossMinor: 25000, netMinor: 24012 });
  });

  it("5. a duplicate processor id is raised once, linking both tenders and both orders", async () => {
    const s = await seedReconTenant();
    const a = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "90.00", placedAt: cairo("2026-12-01T10:00:00") });
    const pa = await seedPayment(s, { orderId: a.id, method: "card", amount: "90.00", gatewayProvider: "paymob", processorTxnId: "pm-7781", createdAt: cairo("2026-12-01T10:01:00") });
    const b = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "90.00", placedAt: cairo("2026-12-01T10:05:00") });
    const pb = await seedPayment(s, { orderId: b.id, method: "card", amount: "90.00", gatewayProvider: null, processorTxnId: "pm-7781", createdAt: cairo("2026-12-01T10:06:00") });
    const { run, exceptions } = await runDailyClose({ tenantId: s.tenantId, userId: s.userId, permissions: ROLE_PERMISSIONS.owner }, DAY, { gateway: null, now: AFTER });
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({ layer: "order_tender", type: "duplicate_processor_txn_id", orderId: a.id, orderPaymentId: pa.id, amountMinor: 9000 });
    expect(exceptions[0].detail).toMatchObject({ processorTxnId: "pm-7781", orderIds: [a.id, b.id], orderPaymentIds: [pa.id, pb.id] });
    expect((await getRun(s.tenantId, run.id)).run.layerStatus.order_tender).toBe("exceptions");
  });
});
