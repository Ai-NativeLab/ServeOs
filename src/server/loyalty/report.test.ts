import { describe, it, expect } from "vitest";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { adjustLoyaltyBalance, getLoyaltyReport } from "./service";
import { seedLoyaltyStore, seedCustomer, webOrder } from "./test-support";

const PHONE = "01012345678";

describe("loyalty report: liability and movements per period", () => {
  it("adds up outstanding credit and points and what moved in the period", async () => {
    const s = await seedLoyaltyStore("lr-report");
    const c = await seedCustomer(s.tenantId, PHONE);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 60, reason: "goodwill" });
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 600, reason: "welcome" });
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { usePoints: true, useCredit: true } }));
    // 100.00: 500 points (50.00) then 50.00 credit; nothing paid in money → nothing earned.
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(s.tenantId, res.orderId, to, s.owner.id);
    const report = await getLoyaltyReport(s.tenantId, { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) });
    expect(report.outstandingCredit).toBe(10);
    expect(report.outstandingPoints).toBe(100);
    expect(report.outstandingPointsValue).toBe(10);
    expect(report.period).toMatchObject({
      creditRedeemed: 50, creditAdjusted: 60, pointsRedeemed: 500, pointsRedeemedValue: 50, pointsAdjusted: 600, pointsEarned: 0,
    });
    const empty = await getLoyaltyReport(s.tenantId, { from: new Date(Date.now() + 7_200_000), to: new Date(Date.now() + 9_000_000) });
    expect(empty.period.creditRedeemed).toBe(0);
    expect(empty.outstandingCredit).toBe(10);
  });
});
