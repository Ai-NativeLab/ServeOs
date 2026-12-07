import { describe, it, expect } from "vitest";
import { adjustLoyaltyBalance, getLoyaltyReport, getPhoneBalance, sweepLoyaltyExpiry } from "./service";
import { seedLoyaltyStore, ledgerFor } from "./test-support";
import { seedPosContext } from "@/server/pos/test-helpers";
import { updateLoyaltyProgram } from "./program";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { recordSale } from "@/server/pos/record-sale";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { openShiftForCtx } from "@/server/pos/test-helpers";

/** Review #6: the sweep reaches every lot due; the liability report neither counts expired points nor nets debts. */

const PHONES = ["01011111111", "01022222222", "01033333333"];
const DAY = 86_400_000;

describe("the expiry sweep covers every lot due, in batches within a time budget", () => {
  it("writes the expiry of a lot that passed its date long ago (not only the last 35 days)", async () => {
    const s = await seedLoyaltyStore("sw-old", { creditEnabled: true, pointsEnabled: true, expiryMonths: 1 });
    // A lot credited ~5 months ago, expired ~4 months ago, never swept.
    await adjustLoyaltyBalance(s.actor, { phone: PHONES[0], currency: "points", amount: 70, reason: "x" }, new Date(Date.now() - 150 * DAY));
    const swept = await sweepLoyaltyExpiry(new Date());
    expect(swept).toMatchObject({ points: 70, complete: true });
    expect((await ledgerFor(s.tenantId)).filter((r) => r.entryType === "expire").map((r) => r.amount)).toEqual(["-70"]);
  });

  it("stops when the time budget is spent and finishes on the next run", async () => {
    const s = await seedLoyaltyStore("sw-batch", { creditEnabled: true, pointsEnabled: true, expiryMonths: 1 });
    for (const phone of PHONES) {
      await adjustLoyaltyBalance(s.actor, { phone, currency: "points", amount: 10, reason: "x" }, new Date(Date.now() - 60 * DAY));
    }
    const first = await sweepLoyaltyExpiry(new Date(), { batchSize: 2, budgetMs: 0 });
    expect(first).toMatchObject({ wallets: 2, points: 20, complete: false });
    const second = await sweepLoyaltyExpiry(new Date(), { batchSize: 2, budgetMs: 0 });
    expect(second).toMatchObject({ wallets: 1, points: 10, complete: true });
    expect(await sweepLoyaltyExpiry(new Date(), { batchSize: 2 })).toMatchObject({ wallets: 0, points: 0, complete: true });
  });
});

describe("the liability report (review #6)", () => {
  it("leaves out points that have expired but are not swept yet", async () => {
    const s = await seedLoyaltyStore("lr-expired", { creditEnabled: true, pointsEnabled: true, expiryMonths: 1 });
    await adjustLoyaltyBalance(s.actor, { phone: PHONES[0], currency: "points", amount: 70, reason: "old" }, new Date(Date.now() - 60 * DAY));
    // Another wallet's activity (touching the first would settle its expiry under the lock).
    await adjustLoyaltyBalance(s.actor, { phone: PHONES[1], currency: "points", amount: 30, reason: "new" });
    const report = await getLoyaltyReport(s.tenantId, { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) });
    expect(report.outstandingPoints).toBe(30);
    expect(report.outstandingPointsValue).toBe(3);
  });

  it("does not net a wallet below zero against the others: debts are reported separately", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    const actor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
    await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
    await adjustLoyaltyBalance(actor, { phone: PHONES[0], currency: "credit", amount: 100, reason: "x" });
    await adjustLoyaltyBalance(actor, { phone: PHONES[1], currency: "credit", amount: 10, reason: "x" });
    // A replayed till sale spends 40.00 from a 10.00 wallet with no hold: it goes to −30.00.
    const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
    const cash = Math.round((total - 40) * 100) / 100;
    await recordSale(s.ctx, {
      clientOrderId: "neg", lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 40 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONES[1] },
      replay: { occurredAt: new Date(), lineSnapshots: [{ productId: s.productId, productNameEn: "M", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }] },
    });
    expect((await getPhoneBalance(s.tenantId, PHONES[1]))!.balance.creditMinor).toBe(-3000);
    const report = await getLoyaltyReport(s.tenantId, { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) });
    expect(report.outstandingCredit).toBe(100);
    expect(report.negativeCredit).toBe(30);
    expect(report.negativeWallets).toBe(1);
  });
});
