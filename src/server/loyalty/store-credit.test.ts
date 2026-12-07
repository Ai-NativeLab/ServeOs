import { describe, it, expect } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, getOrder, transitionStatus, cancelOrderByToken } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { loyaltyClaims, loyaltyLedger, loyaltyPrograms, loyaltyWallets } from "./schema";
import { adjustLoyaltyBalance, getCustomerLoyalty, getPhoneBalance } from "./service";
import { LoyaltyBalanceChangedError, LoyaltyUnavailableError, LoyaltyValidationError } from "./errors";
import { seedLoyaltyStore, seedCustomer, webOrder, ledgerFor } from "./test-support";

const PHONE = "01012345678";

async function fund(actor: Awaited<ReturnType<typeof seedLoyaltyStore>>["actor"], credit: number, phone = PHONE) {
  return adjustLoyaltyBalance(actor, { phone, currency: "credit", amount: credit, reason: "welcome" });
}

describe("store credit: the ledger", () => {
  it("a goodwill credit is an append-only entry; the balance is the ledger sum", async () => {
    const s = await seedLoyaltyStore("sc-adjust");
    const bal = await fund(s.actor, 150);
    expect(bal.creditMinor).toBe(15000);
    // Typed differently, same handset, same wallet.
    const again = await getPhoneBalance(s.tenantId, "+201012345678");
    expect(again?.balance.creditMinor).toBe(15000);
    const rows = await ledgerFor(s.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ currency: "credit", entryType: "adjust", amount: "150.00", reason: "welcome", actorUserId: s.owner.id });
    const actions = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("loyalty.adjusted");
  });

  it("refuses to UPDATE a ledger entry (append-only trigger)", async () => {
    const s = await seedLoyaltyStore("sc-append-only");
    await fund(s.actor, 10);
    const err = await withTenant(s.tenantId, (tx) => tx.update(loyaltyLedger).set({ amount: "999.00" })).catch((e: Error) => e);
    expect(String((err as Error & { cause?: Error }).cause?.message)).toMatch(/append-only/);
  });

  it("an adjustment needs loyalty:manage and a reason, and a deduction cannot go below zero", async () => {
    const s = await seedLoyaltyStore("sc-adjust-rules");
    await expect(adjustLoyaltyBalance({ ...s.actor, permissions: ROLE_PERMISSIONS.staff }, { phone: PHONE, currency: "credit", amount: 10, reason: "x" }))
      .rejects.toBeInstanceOf(LoyaltyValidationError);
    await expect(adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 10, reason: "  " }))
      .rejects.toBeInstanceOf(LoyaltyValidationError);
    await fund(s.actor, 10);
    await expect(adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: -10.01, reason: "oops" }))
      .rejects.toBeInstanceOf(LoyaltyValidationError);
    const after = await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: -10, reason: "oops" });
    expect(after.creditMinor).toBe(0);
  });

  it("isolates wallets, ledger, claims and programmes per tenant (RLS)", async () => {
    const a = await seedLoyaltyStore("sc-rls-a");
    const b = await seedLoyaltyStore("sc-rls-b");
    await fund(a.actor, 10);
    await fund(b.actor, 20);
    const [wb] = await withTenant(b.tenantId, (tx) => tx.select().from(loyaltyWallets));
    await withTenant(b.tenantId, (tx) => tx.insert(loyaltyClaims).values({ tenantId: b.tenantId, walletId: wb.id, deviceId: wb.id, creditAmount: "1.00" }));
    const seen = await withTenant(a.tenantId, async (tx) => ({
      wallets: await tx.select().from(loyaltyWallets),
      ledger: await tx.select().from(loyaltyLedger),
      claims: await tx.select().from(loyaltyClaims),
      programs: await tx.select().from(loyaltyPrograms),
    }));
    expect(seen.wallets).toHaveLength(1);
    expect(seen.ledger.map((r) => r.amount)).toEqual(["10.00"]);
    expect(seen.claims).toHaveLength(0);
    expect(seen.programs.map((p) => p.tenantId)).toEqual([a.tenantId]);
    // And A cannot write into B's wallet.
    await expect(withTenant(a.tenantId, (tx) => tx.insert(loyaltyLedger).values({
      tenantId: b.tenantId, walletId: wb.id, currency: "credit", entryType: "adjust", amount: "5.00",
    }))).rejects.toThrow();
    // Outside withTenant nothing is visible.
    expect(await db.select().from(loyaltyLedger)).toHaveLength(0);
  });
});

describe("store credit: spending at web checkout", () => {
  it("spends credit as a tender on the final total; the order's figures do not change", async () => {
    const s = await seedLoyaltyStore("sc-spend");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 30);
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, {
      customerId: c.id, loyalty: { useCredit: true, expectedCredit: 30 },
    }));
    const o = await getOrder(s.tenantId, res.orderId);
    expect([o.subtotal, o.total, o.discountAmount, o.paymentStatus]).toEqual(["100.00", "100.00", "0.00", "unpaid"]);
    const rows = await ledgerFor(s.tenantId, res.orderId);
    expect(rows.map((r) => [r.currency, r.entryType, r.amount])).toEqual([["credit", "redeem", "-30.00"]]);
    const after = await getCustomerLoyalty(s.tenantId, c.id);
    expect(after?.balance?.creditMinor).toBe(0);
  });

  it("an order fully covered by credit is placed paid", async () => {
    const s = await seedLoyaltyStore("sc-full");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 250);
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 2, { customerId: c.id, loyalty: { useCredit: true, expectedCredit: 200 } }));
    const o = await getOrder(s.tenantId, res.orderId);
    expect(o.paymentStatus).toBe("paid");
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.creditMinor).toBe(5000);
  });

  it("refuses (nothing written) when the balance differs from what the page showed", async () => {
    const s = await seedLoyaltyStore("sc-stale");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 20);
    await expect(placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true, expectedCredit: 30 } })))
      .rejects.toBeInstanceOf(LoyaltyBalanceChangedError);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(orders))).toHaveLength(0);
    expect(await ledgerFor(s.tenantId)).toHaveLength(1);
  });

  it("needs a signed-in account with a VERIFIED phone", async () => {
    const s = await seedLoyaltyStore("sc-unverified");
    const c = await seedCustomer(s.tenantId, PHONE, { verified: false });
    await fund(s.actor, 20);
    await expect(placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true } })))
      .rejects.toBeInstanceOf(LoyaltyUnavailableError);
    await expect(placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { loyalty: { useCredit: true } })))
      .rejects.toBeInstanceOf(LoyaltyUnavailableError);
    expect((await getCustomerLoyalty(s.tenantId, c.id))).toMatchObject({ phoneVerified: false, balance: null });
  });

  it("two checkouts racing for one balance cannot overspend it", async () => {
    const s = await seedLoyaltyStore("sc-race");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 100);
    const attempt = () => placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true, expectedCredit: 100 } }));
    const results = await Promise.allSettled([attempt(), attempt(), attempt()]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(2);
    for (const r of refused) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(LoyaltyBalanceChangedError);
    const [{ sum }] = await withTenant(s.tenantId, (tx) => tx.select({ sum: sql<string>`SUM(${loyaltyLedger.amount})` }).from(loyaltyLedger));
    expect(Number(sum)).toBe(0);
  });

  it("racing checkouts that each take part of the balance never take more than it", async () => {
    const s = await seedLoyaltyStore("sc-race-partial");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 150);
    // No expected amount: each takes min(balance, 100) at its turn under the lock.
    const attempt = () => placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true } }));
    await Promise.all([attempt(), attempt(), attempt()]);
    const rows = await ledgerFor(s.tenantId);
    const spent = rows.filter((r) => r.entryType === "redeem").map((r) => Number(r.amount)).sort();
    expect(spent).toEqual([-100, -50]);
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.creditMinor).toBe(0);
  });

  it("a cancelled or rejected order gives back the credit it used", async () => {
    const s = await seedLoyaltyStore("sc-cancel");
    const c = await seedCustomer(s.tenantId, PHONE);
    await fund(s.actor, 80);
    const a = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true } }));
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.creditMinor).toBe(0);
    await cancelOrderByToken(s.tenantId, a.statusToken);
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.creditMinor).toBe(8000);

    const b = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, { customerId: c.id, loyalty: { useCredit: true } }));
    await transitionStatus(s.tenantId, b.orderId, "rejected", s.owner.id, "out of dough");
    expect((await getCustomerLoyalty(s.tenantId, c.id))?.balance?.creditMinor).toBe(8000);
    const returns = (await ledgerFor(s.tenantId)).filter((r) => r.entryType === "return");
    expect(returns.map((r) => r.amount)).toEqual(["80.00", "80.00"]);
    const actions = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions.filter((a) => a === "loyalty.returned")).toHaveLength(2);
  });

  it("a tenant without a programme sees no change: no rows, no events", async () => {
    const s = await seedLoyaltyStore("sc-off", null);
    const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId));
    await transitionStatus(s.tenantId, res.orderId, "cancelled", s.owner.id);
    expect(await ledgerFor(s.tenantId)).toHaveLength(0);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(loyaltyWallets))).toHaveLength(0);
    const actions = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions.some((a) => a.startsWith("loyalty."))).toBe(false);
    const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, res.orderId)));
    expect(o.paymentStatus).toBe("unpaid");
  });
});
