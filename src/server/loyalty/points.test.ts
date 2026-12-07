import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { createDeliveryArea } from "@/server/branches/service";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { recordSale } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { issueRefund } from "@/server/pos/refund";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance, getCustomerLoyalty, getPhoneBalance, sweepLoyaltyExpiry } from "./service";
import { LoyaltyBalanceChangedError } from "./errors";
import { seedLoyaltyStore, seedCustomer, webOrder, ledgerFor } from "./test-support";

const PHONE = "01012345678";

async function complete(tenantId: string, orderId: string, userId: string) {
  for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenantId, orderId, to, userId);
}

describe("points: earning on completion", () => {
  it("earns on completion, not on placement — on what was paid after discounts, delivery excluded", async () => {
    const s = await seedLoyaltyStore("pt-earn");
    const area = await createDeliveryArea(s.tenantId, s.branchId, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { fulfillmentType: "delivery", areaId: area.id, addressText: "12 Road 9" }));
    expect((await getPhoneBalance(s.tenantId, PHONE))?.balance.points ?? 0).toBe(0);
    for (const to of ["confirmed", "preparing", "ready", "out_for_delivery", "completed"] as const) await transitionStatus(s.tenantId, res.orderId, to, s.owner.id);
    // total 125.00 − delivery 25.00 = 100.00 → 10 points at 1 per 10.00
    expect((await getPhoneBalance(s.tenantId, PHONE))?.balance.points).toBe(10);
    const [earn] = await ledgerFor(s.tenantId, res.orderId);
    expect(earn).toMatchObject({ currency: "points", entryType: "earn", amount: "10" });
    expect(earn.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 360 * 86_400_000);
    const actions = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("loyalty.earned");
  });

  it("a signed-in customer with a verified phone earns into that phone's wallet whatever number was typed", async () => {
    const s = await seedLoyaltyStore("pt-account");
    const c = await seedCustomer(s.tenantId, "01122223333");
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id }));
    await complete(s.tenantId, res.orderId, s.owner.id);
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.points).toBe(10);
    expect(await getPhoneBalance(s.tenantId, PHONE)).toBeNull();
  });

  it("earns nothing when points are off", async () => {
    const s = await seedLoyaltyStore("pt-off", { creditEnabled: true, pointsEnabled: false });
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId));
    await complete(s.tenantId, res.orderId, s.owner.id);
    expect(await ledgerFor(s.tenantId)).toHaveLength(0);
  });
});

describe("points: redeeming at web checkout", () => {
  it("spends points first (capped at the max share), then credit; earns only on the money paid", async () => {
    const s = await seedLoyaltyStore("pt-redeem");
    const c = await seedCustomer(s.tenantId, PHONE);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 800, reason: "welcome" });
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 20, reason: "welcome" });
    // total 100.00, max 50% → 500 points (50.00), then 20.00 credit; 30.00 left to pay.
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, {
      customerId: c.id, loyalty: { usePoints: true, useCredit: true, expectedPoints: 500, expectedCredit: 20 },
    }));
    const rows = await ledgerFor(s.tenantId, res.orderId);
    expect(rows.map((r) => [r.currency, r.entryType, r.amount, r.valueAmount]).sort()).toEqual([
      ["credit", "redeem", "-20.00", null],
      ["points", "redeem", "-500", "50.00"],
    ]);
    await complete(s.tenantId, res.orderId, s.owner.id);
    // earned on 100 − 50 − 20 = 30.00 → 3 points; 800 − 500 + 3
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.points).toBe(303);
  });

  it("does not spend fewer points than the minimum", async () => {
    const s = await seedLoyaltyStore("pt-min");
    const c = await seedCustomer(s.tenantId, PHONE);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 99, reason: "x" });
    await expect(placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { usePoints: true, expectedPoints: 99 } })))
      .rejects.toBeInstanceOf(LoyaltyBalanceChangedError);
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { usePoints: true, expectedPoints: 0 } }));
    expect(await ledgerFor(s.tenantId, res.orderId)).toHaveLength(0);
  });

  it("racing checkouts cannot spend the same points twice", async () => {
    const s = await seedLoyaltyStore("pt-race");
    const c = await seedCustomer(s.tenantId, PHONE);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 500, reason: "x" });
    const attempt = () => placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { usePoints: true, expectedPoints: 500 } }));
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.points).toBe(0);
  });

  it("a cancelled order gives the points back", async () => {
    const s = await seedLoyaltyStore("pt-cancel");
    const c = await seedCustomer(s.tenantId, PHONE);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 500, reason: "x" });
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { usePoints: true } }));
    await transitionStatus(s.tenantId, res.orderId, "cancelled", s.owner.id);
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.points).toBe(500);
  });
});

describe("points: expiry (FIFO, merchant-set period)", () => {
  it("expires the unspent part of a lot after the period; the sweep writes it once", async () => {
    const s = await seedLoyaltyStore("pt-expiry", { creditEnabled: true, pointsEnabled: true, expiryMonths: 12 });
    const t0 = new Date("2026-01-15T10:00:00Z");
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 200, reason: "x" }, t0);
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: -50, reason: "x" }, new Date("2026-02-01T00:00:00Z"));
    await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 30, reason: "x" }, new Date("2026-06-01T00:00:00Z"));
    const before = await getPhoneBalance(s.tenantId, PHONE, new Date("2027-01-14T00:00:00Z"));
    expect(before?.balance.points).toBe(180);
    expect(before?.balance.nextExpiry?.points).toBe(150);
    const after = new Date("2027-01-16T00:00:00Z");
    expect((await getPhoneBalance(s.tenantId, PHONE, after))?.balance.points).toBe(30);
    const swept = await sweepLoyaltyExpiry(after);
    expect(swept.points).toBe(150);
    expect((await sweepLoyaltyExpiry(after)).points).toBe(0);
    const expired = (await ledgerFor(s.tenantId)).filter((r) => r.entryType === "expire");
    expect(expired.map((r) => r.amount)).toEqual(["-150"]);
    expect((await getPhoneBalance(s.tenantId, PHONE, after))?.balance.points).toBe(30);
  });
});

describe("points at the till", () => {
  async function tillSale(quantity: number, phone?: string, replayAt?: Date) {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await updateLoyaltyProgram({ tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner },
      { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
    const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity }], 0).total;
    const receipt = await recordSale(s.ctx, {
      clientOrderId: "sale-1",
      lines: [{ productId: s.productId, quantity, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "pay-1", method: "cash", amount: total, tenderedAmount: total }],
      ...(phone ? { loyalty: { phone } } : {}),
      ...(replayAt ? { replay: { occurredAt: replayAt, lineSnapshots: [{ productId: s.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 100, quantity, lineTotal: 100 * quantity }] } } : {}),
    });
    const actor = { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] };
    return { ...s, receipt, total, actor };
  }

  it("a sale with the customer's phone earns when it is recorded paid", async () => {
    const s = await tillSale(1, PHONE);
    // 114.00 with the fixture's VAT → 11 points
    expect((await getPhoneBalance(s.tenantId, PHONE))?.balance.points).toBe(Math.floor(s.total / 10));
  });

  it("an offline sale earns when it replays, dated from the server's receipt of it (review #1), not the till's clock", async () => {
    const at = new Date(Date.now() - 2 * 86_400_000);
    const s = await tillSale(1, PHONE, at);
    const [earn] = (await ledgerFor(s.tenantId)).filter((r) => r.entryType === "earn");
    expect(Number(earn.amount)).toBe(Math.floor(s.total / 10));
    const now = new Date();
    expect(Math.abs(earn.expiresAt!.getTime() - new Date(now).setUTCMonth(now.getUTCMonth() + 12))).toBeLessThan(3_600_000);
  });

  it("a refund reverses the sale's OWN lot, so an older lot still expires on its date (review #5)", async () => {
    const s = await tillSale(1);
    // Lot A: an older goodwill lot (credited first) that expires in three days.
    const loyaltyActor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
    await adjustLoyaltyBalance(loyaltyActor, { phone: PHONE, currency: "points", amount: 100, reason: "old" }, new Date(Date.now() - 365 * 86_400_000 + 3 * 86_400_000));
    // Lot B: a later sale on the same phone, then refunded in full.
    const sale = await recordSale(s.ctx, {
      clientOrderId: "sale-2", lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], expectedTotal: s.total,
      payments: [{ clientPaymentId: "pay-2", method: "cash", amount: s.total, tenderedAmount: s.total }], loyalty: { phone: PHONE },
    });
    const earned = Math.floor(s.total / 10);
    await issueRefund(s.actor, { orderId: sale.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1", payments: [{ method: "cash", amount: s.total }] });
    const rows = await ledgerFor(s.tenantId);
    const reverse = rows.find((r) => r.entryType === "reverse")!;
    const earn = rows.find((r) => r.entryType === "earn")!;
    expect(reverse.sourceEntryId).toBe(earn.id);
    expect(Number(reverse.amount)).toBe(-earned);
    // After lot A's date: A expires in full and the refunded sale's lot is gone — nothing is left.
    expect((await getPhoneBalance(s.tenantId, PHONE, new Date(Date.now() + 5 * 86_400_000)))?.balance.points).toBe(0);
  });

  it("a walk-in sale with no phone earns nothing", async () => {
    const s = await tillSale(1);
    expect(await ledgerFor(s.tenantId)).toHaveLength(0);
  });

  it("refunds reverse the earned points pro rata, and a full refund reverses them all", async () => {
    const s = await tillSale(2, PHONE);
    const earned = Math.floor(s.total / 10);
    const half = Math.round((s.total / 2) * 100) / 100;
    await issueRefund(s.actor, { orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1", payments: [{ method: "cash", amount: half }] });
    const afterHalf = (await getPhoneBalance(s.tenantId, PHONE))!.balance.points;
    expect(afterHalf).toBe(earned - Math.round(earned / 2));
    await issueRefund(s.actor, { orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-2", payments: [{ method: "cash", amount: Math.round((s.total - half) * 100) / 100 }] });
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.points).toBe(0);
    const reversals = (await ledgerFor(s.tenantId)).filter((r) => r.entryType === "reverse");
    expect(reversals).toHaveLength(2);
  });

  it("a voided sale reverses what it earned", async () => {
    const s = await tillSale(1, PHONE);
    await transitionStatus(s.tenantId, s.receipt.orderId, "cancelled", s.ctx.cashierUserId);
    expect((await getPhoneBalance(s.tenantId, PHONE))!.balance.points).toBe(0);
  });
});
