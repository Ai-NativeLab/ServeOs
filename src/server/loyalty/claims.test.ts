import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orders } from "@/server/ordering/schema";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES, refundTenderSplit } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { recordSale, type RecordSaleInput } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { issueRefund } from "@/server/pos/refund";
import { orderPayments } from "@/server/pos/tender-schema";
import { getSale } from "@/server/pos/sales-history";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance, getPhoneBalance } from "./service";
import { claimLoyalty, lookupForTill, releaseLoyaltyClaim, releaseStaleLoyaltyClaims } from "./claims";
import { loyaltyClaims } from "./schema";
import { LoyaltyBalanceChangedError, LoyaltyValidationError, RefundLoyaltySplitError } from "./errors";
import { ledgerFor } from "./test-support";

const PHONE = "01012345678";

async function till(opts: { programme?: boolean } = {}) {
  const s = await seedPosContext("owner");
  await openShiftForCtx(s.ctx);
  const actor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
  if (opts.programme !== false) await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
  const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
  const sale = (extra: Partial<RecordSaleInput>, id = "sale-1") => recordSale(s.ctx, {
    clientOrderId: id,
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
    expectedTotal: total,
    payments: [{ clientPaymentId: "pay-1", method: "cash", amount: total, tenderedAmount: total }],
    ...extra,
  });
  return { ...s, actor, total, sale, refundActor: { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] } };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

describe("till lookup", () => {
  it("shows the phone's spendable balances, or nothing without a programme", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 40, reason: "x" });
    const found = await lookupForTill(s.tenantId, "+20 101 234 5678");
    expect(found).toMatchObject({ creditMinor: 4000, points: 0 });
    const off = await till({ programme: false });
    expect(await lookupForTill(off.tenantId, PHONE)).toBeNull();
  });
});

describe("till claims: spending needs the server", () => {
  it("a claim holds the balance; a racing claim or a web spend cannot take it", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    const results = await Promise.allSettled([
      claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true }),
      claimLoyalty({ ...s.ctx, deviceId: randomUUID() }, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(LoyaltyBalanceChangedError);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(0);
  });

  it("a sale redeems its claim: credit tendered, claim spent, points earned only on the money paid", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true });
    const cash = round2(s.total - 50);
    const receipt = await s.sale({
      payments: [
        { clientPaymentId: "pay-1", method: "store_credit", amount: 50 },
        { clientPaymentId: "pay-2", method: "cash", amount: cash, tenderedAmount: cash },
      ],
      loyalty: { phone: PHONE, claimId: claim.claimId },
    });
    expect(receipt.paymentStatus).toBe("paid");
    const rows = await ledgerFor(s.tenantId, receipt.orderId);
    expect(rows.map((r) => [r.currency, r.entryType, r.amount]).sort()).toEqual([
      ["credit", "redeem", "-50.00"], ["points", "earn", String(Math.floor(cash / 10))],
    ]);
    const [c] = await withTenant(s.tenantId, (tx) => tx.select().from(loyaltyClaims));
    expect(c.redeemedOrderId).toBe(receipt.orderId);
    const tenders = await withTenant(s.tenantId, (tx) => tx.select().from(orderPayments).where(eq(orderPayments.orderId, receipt.orderId)));
    expect(tenders.map((t) => t.method).sort()).toEqual(["cash", "store_credit"]);
    const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, receipt.orderId)));
    expect(o.total).toBe(s.total.toFixed(2));
    expect(o.customerPhone).toBe(PHONE);
  });

  it("live: a balance tender without a claim, or different from the claim, is refused and nothing is written", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    await expect(s.sale({ payments: [{ clientPaymentId: "p", method: "store_credit", amount: s.total }], loyalty: { phone: PHONE } }))
      .rejects.toThrow(/Unknown tender method/);
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 20, points: 0, ticketTotal: s.total, nameConfirmed: true });
    const cash = round2(s.total - 30);
    await expect(s.sale({
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 30 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONE, claimId: claim.claimId },
    })).rejects.toBeInstanceOf(LoyaltyValidationError);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(orders))).toHaveLength(0);
    // A claim held by another till cannot be redeemed here.
    const other = await claimLoyalty({ ...s.ctx, deviceId: randomUUID() }, { phone: PHONE, credit: 30, points: 0, ticketTotal: s.total, nameConfirmed: true });
    const cash2 = round2(s.total - 30);
    await expect(s.sale({
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 30 }, { clientPaymentId: "p2", method: "cash", amount: cash2, tenderedAmount: cash2 }],
      loyalty: { phone: PHONE, claimId: other.claimId },
    }, "sale-2")).rejects.toBeInstanceOf(LoyaltyValidationError);
  });

  it("points: minimum, maximum share and the balance are enforced on the claim", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 1000, reason: "x" });
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 0, points: 50, ticketTotal: s.total, nameConfirmed: true })).rejects.toBeInstanceOf(LoyaltyValidationError);
    // 50% of 114.00 = 57.00 → at most 570 points
    await expect(claimLoyalty(s.ctx, { phone: PHONE, credit: 0, points: 600, ticketTotal: s.total, nameConfirmed: true })).rejects.toBeInstanceOf(LoyaltyValidationError);
    const ok = await claimLoyalty(s.ctx, { phone: PHONE, credit: 0, points: 570, ticketTotal: s.total, nameConfirmed: true });
    expect(ok.pointsValue).toBe(57);
  });

  it("releasing a claim gives the balance back; only the holding till can", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true });
    expect(await releaseLoyaltyClaim({ ...s.ctx, deviceId: randomUUID() }, claim.claimId)).toBe(false);
    expect(await releaseLoyaltyClaim(s.ctx, claim.claimId)).toBe(true);
    expect(await releaseLoyaltyClaim(s.ctx, claim.claimId)).toBe(false);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(5000);
  });

  it("replay is never refused: a sale whose claim was released still records and debits, audited", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true });
    await releaseStaleLoyaltyClaims(new Date(Date.now() + 25 * 3_600_000));
    // Meanwhile the balance was spent elsewhere.
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: -50, reason: "spent" });
    const cash = round2(s.total - 50);
    const receipt = await s.sale({
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 50 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONE, claimId: claim.claimId },
      replay: { occurredAt: new Date(), lineSnapshots: [{ productId: s.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 100, quantity: 1, lineTotal: 100 }] },
    });
    expect(receipt.orderId).toBeTruthy();
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.creditMinor).toBe(-5000);
    // Review #1: a released hold no longer covers the tender — recorded as an anomaly, with its cause.
    const anomalies = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).filter((e) => e.action === "loyalty.tender_anomaly");
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0].metadata).toMatchObject({ causes: ["claim_released"], debitedCredit: "50.00", claimState: "released" });
  });
});

describe("refunding a sale paid with a balance", () => {
  it("the credit share must go back to credit; points can never come back as cash", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 50, points: 0, ticketTotal: s.total, nameConfirmed: true });
    const cash = round2(s.total - 50);
    const receipt = await s.sale({
      payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 50 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
      loyalty: { phone: PHONE, claimId: claim.claimId },
    });
    const base = { orderId: receipt.orderId, kind: "full" as const, lines: [], reasonCode: "customer_changed_mind" as const };
    await expect(issueRefund(s.refundActor, { ...base, clientRefundId: "r-0", payments: [{ method: "cash", amount: s.total }] }))
      .rejects.toBeInstanceOf(RefundLoyaltySplitError);
    await issueRefund(s.refundActor, { ...base, clientRefundId: "r-1", payments: [{ method: "store_credit", amount: 50 }, { method: "cash", amount: cash }] });
    const bal = (await getPhoneBalance(s.tenantId, PHONE))!.balance;
    expect(bal.creditMinor).toBe(5000);
    expect(bal.points).toBe(0);
  });

  it("a partial refund prefilled with the server's split is accepted (review #10)", async () => {
    const s = await till();
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 50, reason: "x" });
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 500, reason: "x" });
    const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 30, points: 300, ticketTotal: s.total, nameConfirmed: true });
    const cash = round2(s.total - 60);
    const receipt = await s.sale({
      payments: [
        { clientPaymentId: "p1", method: "store_credit", amount: 30 }, { clientPaymentId: "p2", method: "points", amount: 30 },
        { clientPaymentId: "p3", method: "cash", amount: cash, tenderedAmount: cash },
      ],
      loyalty: { phone: PHONE, claimId: claim.claimId },
    });
    const sale = await getSale(s.tenantId, receipt.orderId);
    expect(sale.loyalty).toMatchObject({ creditSpentMinor: 3000, pointsSpent: 300, pointsValueSpentMinor: 3000 });
    const [item] = sale.items;
    const amount = 40;
    const payments = refundTenderSplit(sale.loyalty ?? null, 0, amount);
    expect(payments.map((p) => p.method)).toEqual(["points", "store_credit", "cash"]);
    await issueRefund(s.refundActor, {
      orderId: receipt.orderId, kind: "partial", reasonCode: "customer_changed_mind", clientRefundId: "r-partial",
      lines: [{ orderItemId: item.id, quantity: 1, amount, restock: false }], payments,
    });
    const again = await getSale(s.tenantId, receipt.orderId);
    const before = again.refunds.flatMap((r) => r.payments).reduce((x, p) => x + Math.round(Number(p.amount) * 100), 0);
    expect(refundTenderSplit(again.loyalty ?? null, before, round2(s.total - amount)).reduce((x, p) => x + p.amount, 0)).toBeCloseTo(s.total - amount, 2);
  });
});

