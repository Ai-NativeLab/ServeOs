import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { businessDayWindow } from "./business-day";
import { cashDrawerLayer } from "./cash-drawer";
import { cairo, seedOrder, seedPayment, seedRefund, seedReconTenant, seedShift, type ReconSeed } from "./test-support";

const DAY = "2026-12-01";

async function layerB(s: ReconSeed, toleranceMinor = 0, day = DAY) {
  return withTenant(s.tenantId, async (tx) => cashDrawerLayer(tx, await businessDayWindow(tx, day, s.timeZone), { varianceToleranceMinor: toleranceMinor }));
}

/**
 * Float 200.00; cash sales 300.00 (350.00 handed over, 50.00 change) and
 * 200.00; a 25.00 cash refund from the drawer; pay-in 30.00, pay-out 50.00,
 * safe drop 100.00. Expected 200 + 500 − 25 + 30 − 50 − 100 = 555.00.
 */
async function busyShift(s: ReconSeed, counted: string) {
  const shift = await seedShift(s, {
    openingFloat: "200.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T17:00:00"), counted,
    // The till's own close ignores cash refunds (gatherShift: cashRefunds 0): 580.00.
    posExpected: "580.00",
    movements: [
      { type: "pay_in", amount: "30.00", at: cairo("2026-12-01T09:00:00") },
      { type: "pay_out", amount: "-50.00", at: cairo("2026-12-01T10:00:00") },
      { type: "safe_drop", amount: "-100.00", at: cairo("2026-12-01T12:00:00") },
    ],
  });
  const a = await seedOrder(s, { total: "300.00", placedAt: cairo("2026-12-01T09:30:00") });
  await seedPayment(s, { orderId: a.id, amount: "300.00", tendered: "350.00", change: "50.00", shiftId: shift.id, createdAt: cairo("2026-12-01T09:30:00") });
  const b = await seedOrder(s, { total: "200.00", paymentStatus: "partially_refunded", placedAt: cairo("2026-12-01T11:00:00") });
  await seedPayment(s, { orderId: b.id, amount: "200.00", shiftId: shift.id, createdAt: cairo("2026-12-01T11:00:00") });
  // A card tender on the same shift never touches the drawer.
  const c = await seedOrder(s, { total: "80.00", placedAt: cairo("2026-12-01T11:30:00") });
  await seedPayment(s, { orderId: c.id, method: "card", amount: "80.00", shiftId: shift.id, createdAt: cairo("2026-12-01T11:30:00") });
  await seedRefund(s, { orderId: b.id, total: "25.00", shiftId: shift.id, createdAt: cairo("2026-12-01T15:00:00"), payments: [{ method: "cash", amount: "25.00" }] });
  return shift;
}

describe("layer (b) — cash drawer per shift", () => {
  it("worked example: a drawer short by 20 is a cash_variance of −20.00 with every term shown", async () => {
    const s = await seedReconTenant();
    const shift = await busyShift(s, "535.00");

    const r = await layerB(s);
    expect(r.exceptions).toHaveLength(1);
    expect(r.exceptions[0]).toMatchObject({
      layer: "cash_drawer", type: "cash_variance", shiftId: shift.id, amountMinor: -2000, expectedMinor: 55500, actualMinor: 53500,
    });
    expect(r.totals.shifts).toEqual([expect.objectContaining({
      shiftId: shift.id, openingFloatMinor: 20000, cashTendersMinor: 50000, cashRefundsMinor: 2500,
      payInsMinor: 3000, payOutsMinor: 5000, safeDropsMinor: 10000,
      expectedMinor: 55500, countedMinor: 53500, varianceMinor: -2000, flagged: true, posExpectedMinor: 58000,
    })]);
    expect(r.totals).toMatchObject({ expectedCashMinor: 55500, countedCashMinor: 53500, varianceMinor: -2000 });
  });

  it("a variance inside the merchant's tolerance is not raised; exactly at it is not either; over it is", async () => {
    const s = await seedReconTenant();
    await busyShift(s, "535.00");
    expect((await layerB(s, 2000)).exceptions).toEqual([]);
    expect((await layerB(s, 1999)).exceptions.map((e) => e.type)).toEqual(["cash_variance"]);
  });

  it("a counted drawer that matches is balanced", async () => {
    const s = await seedReconTenant();
    await busyShift(s, "555.00");
    const r = await layerB(s);
    expect(r.exceptions).toEqual([]);
    expect(r.totals.shifts[0]).toMatchObject({ varianceMinor: 0, flagged: false });
  });

  it("belongs to the day it closes; a drawer open since before the day is raised, one opened today is only counted", async () => {
    const s = await seedReconTenant();
    await seedShift(s, { openingFloat: "100.00", openedAt: cairo("2026-11-30T18:00:00"), closedAt: cairo("2026-12-02T01:00:00"), counted: "100.00" });
    const stale = await seedShift(s, { openingFloat: "100.00", openedAt: cairo("2026-11-30T08:00:00") });
    const r = await layerB(s);
    expect(r.exceptions.map((e) => [e.type, e.shiftId])).toEqual([["shift_not_closed", stale.id]]);
    expect(r.totals.shifts).toEqual([]);
    expect((await layerB(s, 0, "2026-12-02")).totals.shifts).toHaveLength(1);
  });

  it("balances recorded on the dashboard are reported outside the till and never counted in a drawer", async () => {
    const s = await seedReconTenant();
    const shift = await seedShift(s, { openingFloat: "100.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T20:00:00"), counted: "100.00" });
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "136.80", depositAmount: "27.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "27.00", gatewayProvider: "paymob", processorTxnId: "pm-b1", createdAt: cairo("2026-12-01T09:05:00") });
    await seedPayment(s, { orderId: o.id, method: "other", amount: "109.80", collectedVia: "courier", createdAt: cairo("2026-12-01T19:00:00") });
    // A dashboard cash refund has no drawer either.
    const p = await seedOrder(s, { channel: "web", paymentMethod: "cash", paymentStatus: "partially_refunded", total: "50.00", placedAt: cairo("2026-12-01T10:00:00") });
    await seedRefund(s, { orderId: p.id, total: "10.00", createdAt: cairo("2026-12-01T12:00:00"), payments: [{ method: "cash", amount: "10.00" }] });

    const r = await layerB(s);
    expect(r.exceptions).toEqual([]);
    expect(r.totals.outsideTill).toEqual({ count: 1, minor: 10980, byVia: { courier: 10980 }, cashRefundsWithoutShift: { count: 1, minor: 1000 } });
    expect(r.totals.shifts[0]).toMatchObject({ shiftId: shift.id, cashTendersMinor: 0, expectedMinor: 10000, varianceMinor: 0 });
  });

  it("flags cash in no drawer, outside-the-till money inside a drawer, and a shift that does not exist", async () => {
    const s = await seedReconTenant();
    const shift = await seedShift(s, { openingFloat: "0.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T20:00:00"), counted: "10.00" });
    const o = await seedOrder(s, { total: "40.00", placedAt: cairo("2026-12-01T09:00:00") });
    const loose = await seedPayment(s, { orderId: o.id, amount: "10.00", createdAt: cairo("2026-12-01T09:00:00") });
    const inside = await seedPayment(s, { orderId: o.id, method: "other", amount: "10.00", collectedVia: "bank_transfer", shiftId: shift.id, createdAt: cairo("2026-12-01T09:00:00") });
    const ghost = await seedPayment(s, { orderId: o.id, amount: "10.00", shiftId: "00000000-0000-4000-8000-000000000001", createdAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, amount: "10.00", shiftId: shift.id, createdAt: cairo("2026-12-01T09:00:00") });

    const r = await layerB(s);
    expect(r.exceptions.map((e) => [e.type, e.orderPaymentId, e.amountMinor]).sort()).toEqual([
      ["cash_tender_without_shift", loose.id, 1000],
      ["outside_till_tender_in_shift", inside.id, 1000],
      ["unknown_shift_reference", ghost.id, 1000],
    ].sort());
    // The outside-the-till tender is not counted in the drawer it names.
    expect(r.totals.shifts[0]).toMatchObject({ cashTendersMinor: 1000, expectedMinor: 1000, varianceMinor: 0 });
  });

  it("a closed shift with no closing count is raised", async () => {
    const s = await seedReconTenant();
    const shift = await seedShift(s, { openingFloat: "50.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T20:00:00") });
    const r = await layerB(s);
    expect(r.exceptions).toEqual([expect.objectContaining({ type: "shift_not_counted", shiftId: shift.id, expectedMinor: 5000 })]);
    expect(r.totals.shifts[0]).toMatchObject({ countedMinor: null, varianceMinor: null });
  });
});
