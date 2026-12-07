import { describe, it, expect } from "vitest";
import { isUsablePhone, planTillRedemption, claimTenders, fullRefundTenders, partialRefundTenders, tillSpendBlock, type TillCustomer } from "./loyalty";

const customer: TillCustomer = {
  phone: "01012345678", name: "Mona", credit: 30, points: 800,
  rules: { creditEnabled: true, pointsEnabled: true, pointValue: "0.10", minRedeemPoints: 100, maxRedeemPercent: 50, earnPoints: 1, earnPerAmount: "10.00", expiryMonths: 12, tillSpendEnabled: true, tillSpendLimit: "100.00" },
  verification: "otp",
};

describe("till loyalty helpers (G13)", () => {
  it("recognises a phone worth looking up; the walk-in sentinel is not one", () => {
    expect(isUsablePhone("01012345678")).toBe(true);
    expect(isUsablePhone("+20 10 1234 5678")).toBe(true);
    expect(isUsablePhone("000000000")).toBe(false);
    expect(isUsablePhone("123")).toBe(false);
  });

  it("plans points first (max share), then credit, on the ticket total", () => {
    expect(planTillRedemption(customer, 114, { credit: true, points: true })).toEqual({ points: 570, pointsValueMinor: 5700, creditMinor: 3000 });
    expect(planTillRedemption(customer, 114, { credit: true, points: false })).toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 3000 });
    expect(planTillRedemption({ ...customer, points: 50 }, 114, { credit: false, points: true }).points).toBe(0);
  });

  it("turns a claim into exactly its tenders", () => {
    expect(claimTenders({ credit: 30, pointsValue: 57 })).toEqual([
      { method: "points", amount: 57 }, { method: "store_credit", amount: 30 },
    ]);
    expect(claimTenders({ credit: 0, pointsValue: 0 })).toEqual([]);
  });
});

describe("fullRefundTenders", () => {
  it("gives the balance tenders back first, the rest in cash", () => {
    const tenders = [{ method: "points", amount: "57.00" }, { method: "store_credit", amount: "30.00" }, { method: "cash", amount: "27.00" }];
    expect(fullRefundTenders(tenders, [])).toEqual([
      { method: "points", amount: 57 }, { method: "store_credit", amount: 30 }, { method: "cash", amount: 27 },
    ]);
    expect(fullRefundTenders([{ method: "cash", amount: "114.00" }], [])).toEqual([{ method: "cash", amount: 114 }]);
    expect(fullRefundTenders(tenders, [{ method: "points", amount: "57.00" }])).toEqual([
      { method: "store_credit", amount: 30 }, { method: "cash", amount: 27 },
    ]);
  });
});

describe("the till's spend check (review #3)", () => {
  const byName: TillCustomer = { ...customer, credit: 300, verification: "name" };

  it("without a code, the plan stays within the merchant's per-sale cap", () => {
    expect(planTillRedemption(byName, 570, { credit: true, points: false })).toEqual({ points: 0, pointsValueMinor: 0, creditMinor: 10_000 });
    expect(planTillRedemption(byName, 570, { credit: true, points: true })).toEqual({ points: 800, pointsValueMinor: 8000, creditMinor: 2000 });
    expect(planTillRedemption({ ...customer, credit: 300 }, 570, { credit: true, points: false }).creditMinor).toBe(30_000);
  });

  it("says what stops a spend: switched off, or a name not yet confirmed", () => {
    expect(tillSpendBlock({ ...customer, verification: "off" }, false)).toMatch(/switched off/);
    expect(tillSpendBlock(byName, false)).toMatch(/Confirm/);
    expect(tillSpendBlock(byName, true)).toBeNull();
    expect(tillSpendBlock(customer, false)).toBeNull();
  });
});

describe("partialRefundTenders (review #10)", () => {
  const loyalty = {
    totalMinor: 11400, creditSpentMinor: 3000, pointsSpent: 300, pointsValueSpentMinor: 3000,
    creditReturnedMinor: 0, pointsReturned: 0, pointsValueReturnedMinor: 0,
  };
  it("prefills the server's split for the lines chosen", () => {
    expect(partialRefundTenders({ loyalty, refunds: [] }, 57)).toEqual([
      { method: "points", amount: 15 }, { method: "store_credit", amount: 15 }, { method: "cash", amount: 27 },
    ]);
  });
  it("counts earlier refunds; a sale with no balance is all cash", () => {
    const after = { ...loyalty, creditReturnedMinor: 1500, pointsReturned: 150, pointsValueReturnedMinor: 1500 };
    expect(partialRefundTenders({ loyalty: after, refunds: [{ payments: [{ method: "points", amount: "15.00" }, { method: "store_credit", amount: "15.00" }, { method: "cash", amount: "27.00" }] }] }, 57))
      .toEqual([{ method: "points", amount: 15 }, { method: "store_credit", amount: 15 }, { method: "cash", amount: 27 }]);
    expect(partialRefundTenders({ refunds: [] }, 20)).toEqual([{ method: "cash", amount: 20 }]);
  });
});

