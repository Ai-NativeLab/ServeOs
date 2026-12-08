import { and, desc, eq, gte, inArray, isNull, lt } from "drizzle-orm";
import type { db } from "@/db/client";
import { posShifts, cashCounts, cashMovements } from "@/server/pos/shift-schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { computeExpectedCash, computeVariance, isVarianceFlagged } from "@/server/pos/shift-math";
import type { BusinessDayWindow } from "./business-day";
import { toMinor } from "./minor";
import { addTo, type ExceptionDraft, type MinorByKey } from "./types";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Layer (b): the cash drawer, per shift (design addendum §B4). Read-only.
 *
 * A shift belongs to the business day it CLOSED in. Its expected cash is the
 * till's own formula (`computeExpectedCash`, `pos/shift-math.ts`) evaluated
 * on integer minor units — the formula is linear, so it is exact there — and,
 * unlike the till's close today, it subtracts the cash refunds paid from the
 * drawer. Money recorded outside any till (`collected_via`) is reported on its
 * own and never enters a drawer.
 */

export type DrawerRow = {
  shiftId: string;
  branchId: string;
  deviceId: string;
  openedAt: string;
  closedAt: string;
  openingFloatMinor: number;
  cashTendersMinor: number;
  cashRefundsMinor: number;
  payInsMinor: number;
  payOutsMinor: number;
  safeDropsMinor: number;
  expectedMinor: number;
  countedMinor: number | null;
  varianceMinor: number | null;
  /** What the till's own close stored as expected, when it differs (it ignores cash refunds). */
  posExpectedMinor: number | null;
  flagged: boolean;
};

export type CashDrawerTotals = {
  shifts: DrawerRow[];
  /** Σ over the day's counted shifts. */
  expectedCashMinor: number;
  countedCashMinor: number;
  varianceMinor: number;
  /** Drawers opened during the day and still open: reconciled on the day they close. */
  openShifts: number;
  /** Balances recorded on the dashboard during the day (`collected_via`): money in no till. */
  outsideTill: { count: number; minor: number; byVia: MinorByKey; cashRefundsWithoutShift: { count: number; minor: number } };
};

export async function cashDrawerLayer(
  tx: Tx, w: BusinessDayWindow, opts: { varianceToleranceMinor: number },
): Promise<{ exceptions: ExceptionDraft[]; totals: CashDrawerTotals }> {
  const exceptions: ExceptionDraft[] = [];
  const totals: CashDrawerTotals = {
    shifts: [], expectedCashMinor: 0, countedCashMinor: 0, varianceMinor: 0, openShifts: 0,
    outsideTill: { count: 0, minor: 0, byVia: {}, cashRefundsWithoutShift: { count: 0, minor: 0 } },
  };

  const closed = await tx.select().from(posShifts).where(and(
    eq(posShifts.status, "closed"), gte(posShifts.closedAt, w.start), lt(posShifts.closedAt, w.end)));
  const stillOpen = await tx.select().from(posShifts).where(and(eq(posShifts.status, "open"), lt(posShifts.openedAt, w.end)));
  for (const s of stillOpen) {
    if (s.openedAt < w.start) {
      // Open since before this day began: nobody has counted it for a whole day.
      exceptions.push({
        layer: "cash_drawer", type: "shift_not_closed", shiftId: s.id, amountMinor: 0,
        detail: { openedAt: s.openedAt.toISOString(), deviceId: s.deviceId, branchId: s.branchId },
      });
    } else {
      totals.openShifts += 1;
    }
  }

  for (const shift of closed.sort((a, b) => a.closedAt!.getTime() - b.closedAt!.getTime())) {
    const row = await drawerRow(tx, shift);
    row.flagged = row.varianceMinor !== null && isVarianceFlagged(row.varianceMinor, opts.varianceToleranceMinor);
    totals.shifts.push(row);
    if (row.countedMinor === null) {
      exceptions.push({
        layer: "cash_drawer", type: "shift_not_counted", shiftId: shift.id, amountMinor: 0,
        expectedMinor: row.expectedMinor, actualMinor: null, detail: { closedAt: row.closedAt },
      });
      continue;
    }
    totals.expectedCashMinor += row.expectedMinor;
    totals.countedCashMinor += row.countedMinor;
    totals.varianceMinor += row.varianceMinor!;
    if (row.flagged) {
      exceptions.push({
        layer: "cash_drawer", type: "cash_variance", shiftId: shift.id,
        amountMinor: row.varianceMinor!, expectedMinor: row.expectedMinor, actualMinor: row.countedMinor,
        detail: {
          toleranceMinor: opts.varianceToleranceMinor, direction: row.varianceMinor! < 0 ? "short" : "over",
          deviceId: row.deviceId, branchId: row.branchId,
        },
      });
    }
  }

  // Per-tender checks on money taken during the day.
  const dayTenders = await tx.select().from(orderPayments).where(and(gte(orderPayments.createdAt, w.start), lt(orderPayments.createdAt, w.end)));
  const namedShiftIds = [...new Set(dayTenders.map((p) => p.shiftId).filter((id): id is string => id !== null))];
  const knownShifts = new Set(namedShiftIds.length
    ? (await tx.select({ id: posShifts.id }).from(posShifts).where(inArray(posShifts.id, namedShiftIds))).map((r) => r.id)
    : []);
  for (const p of dayTenders) {
    const base = { layer: "cash_drawer" as const, orderId: p.orderId, orderPaymentId: p.id, amountMinor: toMinor(p.amount) };
    if (p.collectedVia) {
      totals.outsideTill.count += 1;
      totals.outsideTill.minor += base.amountMinor;
      addTo(totals.outsideTill.byVia, p.collectedVia, base.amountMinor);
      if (p.shiftId) exceptions.push({ ...base, type: "outside_till_tender_in_shift", shiftId: p.shiftId, detail: { collectedVia: p.collectedVia } });
      continue;
    }
    if (p.shiftId && !knownShifts.has(p.shiftId)) {
      exceptions.push({ ...base, type: "unknown_shift_reference", detail: { namedShiftId: p.shiftId, method: p.method } });
      continue;
    }
    if (p.method === "cash" && !p.shiftId) {
      exceptions.push({ ...base, type: "cash_tender_without_shift", detail: { method: p.method } });
    }
  }

  const looseCashRefunds = await tx.select({ amount: refundPayments.amount }).from(refundPayments)
    .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
    .where(and(eq(refundPayments.method, "cash"), isNull(refunds.shiftId), gte(refunds.createdAt, w.start), lt(refunds.createdAt, w.end)));
  totals.outsideTill.cashRefundsWithoutShift = {
    count: looseCashRefunds.length,
    minor: looseCashRefunds.reduce((n, r) => n + toMinor(r.amount), 0),
  };

  // Refunds naming a drawer that does not exist.
  const dayRefunds = await tx.select().from(refunds).where(and(gte(refunds.createdAt, w.start), lt(refunds.createdAt, w.end)));
  const refundShiftIds = [...new Set(dayRefunds.map((r) => r.shiftId).filter((id): id is string => id !== null))];
  const knownRefundShifts = new Set(refundShiftIds.length
    ? (await tx.select({ id: posShifts.id }).from(posShifts).where(inArray(posShifts.id, refundShiftIds))).map((r) => r.id)
    : []);
  for (const r of dayRefunds) {
    if (r.shiftId && !knownRefundShifts.has(r.shiftId)) {
      exceptions.push({
        layer: "cash_drawer", type: "unknown_shift_reference", orderId: r.orderId, refundId: r.id,
        amountMinor: -toMinor(r.totalAmount), detail: { namedShiftId: r.shiftId },
      });
    }
  }

  return { exceptions, totals };
}

async function drawerRow(tx: Tx, shift: typeof posShifts.$inferSelect): Promise<DrawerRow> {
  const tenders = await tx.select({ amount: orderPayments.amount }).from(orderPayments)
    .where(and(eq(orderPayments.shiftId, shift.id), eq(orderPayments.method, "cash"), isNull(orderPayments.collectedVia)));
  const cashRefunds = await tx.select({ amount: refundPayments.amount }).from(refundPayments)
    .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
    .where(and(eq(refunds.shiftId, shift.id), eq(refundPayments.method, "cash")));
  const movements = await tx.select().from(cashMovements).where(eq(cashMovements.shiftId, shift.id));
  const [closing] = await tx.select().from(cashCounts)
    .where(and(eq(cashCounts.shiftId, shift.id), eq(cashCounts.kind, "closing")))
    .orderBy(desc(cashCounts.createdAt)).limit(1);

  const magnitude = (type: string) => movements.filter((m) => m.type === type).reduce((n, m) => n + Math.abs(toMinor(m.amount)), 0);
  const terms = {
    openingFloat: toMinor(shift.openingFloat),
    cashTenders: tenders.reduce((n, t) => n + toMinor(t.amount), 0),
    cashRefunds: cashRefunds.reduce((n, t) => n + toMinor(t.amount), 0),
    payIns: magnitude("pay_in"),
    payOuts: magnitude("pay_out"),
    safeDrops: magnitude("safe_drop"),
  };
  // The till's formula, on integers: round2 of an integer is that integer.
  const expectedMinor = computeExpectedCash(terms);
  const countedMinor = closing ? toMinor(closing.countedTotal) : null;
  const varianceMinor = countedMinor === null ? null : computeVariance(countedMinor, expectedMinor);
  const posExpected = closing ? toMinor(closing.expectedTotal) : null;

  return {
    shiftId: shift.id, branchId: shift.branchId, deviceId: shift.deviceId,
    openedAt: shift.openedAt.toISOString(), closedAt: shift.closedAt!.toISOString(),
    openingFloatMinor: terms.openingFloat, cashTendersMinor: terms.cashTenders, cashRefundsMinor: terms.cashRefunds,
    payInsMinor: terms.payIns, payOutsMinor: terms.payOuts, safeDropsMinor: terms.safeDrops,
    expectedMinor, countedMinor, varianceMinor,
    posExpectedMinor: posExpected !== null && posExpected !== expectedMinor ? posExpected : null,
    flagged: false,
  };
}
