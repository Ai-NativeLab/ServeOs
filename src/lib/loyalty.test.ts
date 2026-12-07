import { describe, it, expect } from "vitest";
import {
  toMinor, fromMinor, earnPoints, planRedemption, cumulativeShare, pointsToExpire, refundLoyaltyShare, refundTenderSplit,
  DEFAULT_LOYALTY_RULES, type LoyaltyRules,
} from "./loyalty";

const rules: LoyaltyRules = { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true };

describe("minor units", () => {
  it("converts once, without float drift", () => {
    expect(toMinor("0.10")).toBe(10);
    expect(toMinor(19.99)).toBe(1999);
    expect(toMinor("114.00")).toBe(11400);
    expect(fromMinor(1999)).toBe(19.99);
  });
});

describe("earnPoints", () => {
  it("floors per whole step of the earn rate", () => {
    // default: 1 point per 10.00
    expect(earnPoints(toMinor("99.99"), rules)).toBe(9);
    expect(earnPoints(toMinor("100.00"), rules)).toBe(10);
    expect(earnPoints(0, rules)).toBe(0);
    expect(earnPoints(-500, rules)).toBe(0);
  });
  it("multiplies by the points per step", () => {
    expect(earnPoints(toMinor("50"), { ...rules, earnPoints: 3, earnPerAmount: "5.00" })).toBe(30);
  });
  it("earns nothing when points are off", () => {
    expect(earnPoints(toMinor("100"), { ...rules, pointsEnabled: false })).toBe(0);
  });
});

describe("planRedemption", () => {
  it("uses points first, capped by the maximum share, then credit for the rest", () => {
    // total 200.00, max 50% → at most 100.00 of points = 1000 points at 0.10
    const plan = planRedemption({ totalMinor: 20000, creditMinor: 50000, points: 5000, rules, usePoints: true, useCredit: true });
    expect(plan).toEqual({ points: 1000, pointsValueMinor: 10000, creditMinor: 10000 });
  });
  it("refuses points under the minimum", () => {
    const plan = planRedemption({ totalMinor: 20000, creditMinor: 0, points: 99, rules, usePoints: true, useCredit: false });
    expect(plan).toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 0 });
  });
  it("never spends more credit than the total or the balance", () => {
    expect(planRedemption({ totalMinor: 5000, creditMinor: 3000, points: 0, rules, usePoints: false, useCredit: true }))
      .toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 3000 });
    expect(planRedemption({ totalMinor: 5000, creditMinor: 9000, points: 0, rules, usePoints: false, useCredit: true }))
      .toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 5000 });
  });
  it("spends nothing from a disabled programme or a negative balance", () => {
    expect(planRedemption({ totalMinor: 5000, creditMinor: 3000, points: 2000, rules: { ...rules, creditEnabled: false, pointsEnabled: false }, usePoints: true, useCredit: true }))
      .toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 0 });
    expect(planRedemption({ totalMinor: 5000, creditMinor: -100, points: -40, rules, usePoints: true, useCredit: true }))
      .toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 0 });
  });
});

describe("cumulativeShare", () => {
  it("is pro rata, rounded half up, and exact once fully refunded", () => {
    expect(cumulativeShare(1000, 5000, 10000)).toBe(500);
    expect(cumulativeShare(1, 5000, 10000)).toBe(1); // 0.5 rounds up
    expect(cumulativeShare(333, 3333, 10000)).toBe(111);
    expect(cumulativeShare(333, 10000, 10000)).toBe(333);
    expect(cumulativeShare(333, 12000, 10000)).toBe(333);
    expect(cumulativeShare(333, 0, 10000)).toBe(0);
  });
  it("three thirds always sum to the whole", () => {
    const a = cumulativeShare(100, 3333, 10000);
    const b = cumulativeShare(100, 6666, 10000) - a;
    const c = cumulativeShare(100, 10000, 10000) - a - b;
    expect(a + b + c).toBe(100);
  });
});

describe("refundLoyaltyShare", () => {
  it("returns this refund's share of each loyalty tender, cumulatively", () => {
    const order = { totalMinor: 10000, creditSpentMinor: 2000, pointsSpent: 300, pointsValueSpentMinor: 3000 };
    const first = refundLoyaltyShare(order, { refundedBeforeMinor: 0, creditReturnedMinor: 0, pointsReturned: 0, pointsValueReturnedMinor: 0 }, 5000);
    expect(first).toEqual({ creditMinor: 1000, points: 150, pointsValueMinor: 1500 });
    const second = refundLoyaltyShare(order, { refundedBeforeMinor: 5000, creditReturnedMinor: 1000, pointsReturned: 150, pointsValueReturnedMinor: 1500 }, 5000);
    expect(second).toEqual({ creditMinor: 1000, points: 150, pointsValueMinor: 1500 });
  });
  it("values the points given back at the points' own rate, never a separately rounded share (review #7)", () => {
    // 573 points paid 57.30. A 0.50 refund of a 100.00 order: round(2.865) = 3 points → 0.30, not round(28.65) = 0.29.
    const order = { totalMinor: 10000, creditSpentMinor: 0, pointsSpent: 573, pointsValueSpentMinor: 5730 };
    const none = { refundedBeforeMinor: 0, creditReturnedMinor: 0, pointsReturned: 0, pointsValueReturnedMinor: 0 };
    expect(refundLoyaltyShare(order, none, 50)).toEqual({ creditMinor: 0, points: 3, pointsValueMinor: 30 });
    // The last refund gives back exactly what is left of both.
    expect(refundLoyaltyShare(order, { refundedBeforeMinor: 50, creditReturnedMinor: 0, pointsReturned: 3, pointsValueReturnedMinor: 30 }, 9950))
      .toEqual({ creditMinor: 0, points: 570, pointsValueMinor: 5700 });
  });
  it("is zero for an order that spent nothing", () => {
    expect(refundLoyaltyShare({ totalMinor: 10000, creditSpentMinor: 0, pointsSpent: 0, pointsValueSpentMinor: 0 },
      { refundedBeforeMinor: 0, creditReturnedMinor: 0, pointsReturned: 0, pointsValueReturnedMinor: 0 }, 10000))
      .toEqual({ creditMinor: 0, points: 0, pointsValueMinor: 0 });
  });
});

describe("pointsToExpire (FIFO by credit time)", () => {
  const d = (s: string) => new Date(s);
  it("expires the unspent remainder of a lot whose date has passed", () => {
    const entries = [
      { id: "a", entryType: "earn" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2027-01-01"), sourceEntryId: null },
      { id: "b", entryType: "earn" as const, amount: 50, createdAt: d("2026-06-01"), expiresAt: d("2027-06-01"), sourceEntryId: null },
      { id: "c", entryType: "redeem" as const, amount: -30, createdAt: d("2026-07-01"), expiresAt: null, sourceEntryId: null },
    ];
    expect(pointsToExpire(entries, 0, d("2026-12-31"))).toEqual([]);
    // the 30 spent came off the oldest lot, so 70 of it expires
    expect(pointsToExpire(entries, 0, d("2027-01-02"))).toEqual([{ lotId: "a", points: 70 }]);
  });
  it("does not expire a lot twice", () => {
    const entries = [
      { id: "a", entryType: "earn" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2027-01-01"), sourceEntryId: null },
      { id: "x", entryType: "expire" as const, amount: -100, createdAt: d("2027-01-02"), expiresAt: null, sourceEntryId: "a" },
      { id: "b", entryType: "earn" as const, amount: 50, createdAt: d("2027-02-01"), expiresAt: d("2028-02-01"), sourceEntryId: null },
      { id: "c", entryType: "redeem" as const, amount: -20, createdAt: d("2027-03-01"), expiresAt: null, sourceEntryId: null },
    ];
    expect(pointsToExpire(entries, 0, d("2027-06-01"))).toEqual([]);
    expect(pointsToExpire(entries, 0, d("2028-03-01"))).toEqual([{ lotId: "b", points: 30 }]);
  });
  it("treats points held by a till as spent, so they cannot expire under the hold", () => {
    const entries = [
      { id: "a", entryType: "earn" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2027-01-01"), sourceEntryId: null },
    ];
    expect(pointsToExpire(entries, 40, d("2027-01-02"))).toEqual([{ lotId: "a", points: 60 }]);
  });
  it("expires nothing from a wallet in deficit", () => {
    const entries = [
      { id: "a", entryType: "earn" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2027-01-01"), sourceEntryId: null },
      { id: "r", entryType: "reverse" as const, amount: -150, createdAt: d("2026-02-01"), expiresAt: null, sourceEntryId: null },
    ];
    expect(pointsToExpire(entries, 0, d("2027-02-01"))).toEqual([]);
  });
  it("a reversal naming its lot consumes that lot first, so it cannot rescue an older lot from expiry (review #5)", () => {
    // Lot A (old, expiring soon); order B earns lot B, is refunded, and its points are reversed.
    const entries = [
      { id: "A", entryType: "adjust" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2026-06-01"), sourceEntryId: null },
      { id: "B", entryType: "earn" as const, amount: 100, createdAt: d("2026-03-01"), expiresAt: d("2027-03-01"), sourceEntryId: null },
      { id: "rB", entryType: "reverse" as const, amount: -100, createdAt: d("2026-04-01"), expiresAt: null, sourceEntryId: "B" },
    ];
    expect(pointsToExpire(entries, 0, d("2026-06-02"))).toEqual([{ lotId: "A", points: 100 }]);
  });
  it("a reversal larger than its lot spills over oldest-first", () => {
    const entries = [
      { id: "A", entryType: "adjust" as const, amount: 100, createdAt: d("2026-01-01"), expiresAt: d("2026-06-01"), sourceEntryId: null },
      { id: "B", entryType: "earn" as const, amount: 30, createdAt: d("2026-03-01"), expiresAt: d("2027-03-01"), sourceEntryId: null },
      { id: "rB", entryType: "reverse" as const, amount: -50, createdAt: d("2026-04-01"), expiresAt: null, sourceEntryId: "B" },
    ];
    expect(pointsToExpire(entries, 0, d("2026-06-02"))).toEqual([{ lotId: "A", points: 80 }]);
  });
});

describe("refundTenderSplit — the refund form's prefill (review #10)", () => {
  const basis = {
    totalMinor: 10000, creditSpentMinor: 2000, pointsSpent: 300, pointsValueSpentMinor: 3000,
    creditReturnedMinor: 0, pointsReturned: 0, pointsValueReturnedMinor: 0,
  };
  it("splits a partial refund the way the server will require: points, then credit, the rest in cash", () => {
    expect(refundTenderSplit(basis, 0, 50)).toEqual([
      { method: "points", amount: 15 }, { method: "store_credit", amount: 10 }, { method: "cash", amount: 25 },
    ]);
  });
  it("accounts for what earlier refunds already gave back", () => {
    const after = { ...basis, creditReturnedMinor: 1000, pointsReturned: 150, pointsValueReturnedMinor: 1500 };
    expect(refundTenderSplit(after, 5000, 50)).toEqual([
      { method: "points", amount: 15 }, { method: "store_credit", amount: 10 }, { method: "cash", amount: 25 },
    ]);
  });
  it("is all cash for a sale that touched no balance", () => {
    expect(refundTenderSplit(null, 0, 42.5)).toEqual([{ method: "cash", amount: 42.5 }]);
  });
});

