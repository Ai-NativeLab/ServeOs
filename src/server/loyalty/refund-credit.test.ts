import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { recordSale } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { issueRefund } from "@/server/pos/refund";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { auditEvents } from "@/server/audit/schema";
import { updateLoyaltyProgram } from "./program";
import { getPhoneBalance } from "./service";
import { LoyaltyUnavailableError, RefundLoyaltySplitError } from "./errors";
import { ledgerFor } from "./test-support";

async function paidSale(opts: { credit: boolean } = { credit: true }) {
  const s = await seedPosContext("owner");
  await openShiftForCtx(s.ctx);
  if (opts.credit) {
    await updateLoyaltyProgram({ tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner }, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true });
  }
  const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
  const receipt = await recordSale(s.ctx, {
    clientOrderId: "sale-1",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
    expectedTotal: total,
    payments: [{ clientPaymentId: "pay-1", method: "cash", amount: total, tenderedAmount: total }],
  });
  const actor = { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] };
  return { ...s, receipt, total, actor };
}

describe("refund to store credit (completing the stub)", () => {
  it("issues the refunded amount to the customer's wallet, atomically with the refund", async () => {
    const s = await paidSale();
    await issueRefund(s.actor, {
      orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
      payments: [{ method: "store_credit", amount: s.total }], creditPhone: "01099998888",
    });
    const bal = await getPhoneBalance(s.tenantId, "01099998888");
    expect(bal?.balance.creditMinor).toBe(Math.round(s.total * 100));
    const [refund] = await withTenant(s.tenantId, (tx) => tx.select().from(refunds));
    const rows = await ledgerFor(s.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ currency: "credit", entryType: "issue", refundId: refund.id, orderId: s.receipt.orderId });
    const actions = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("loyalty.credit_issued");
  });

  it("refuses a walk-in sale's refund to credit with no phone — and writes no refund", async () => {
    const s = await paidSale();
    await expect(issueRefund(s.actor, {
      orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
      payments: [{ method: "store_credit", amount: s.total }],
    })).rejects.toBeInstanceOf(LoyaltyUnavailableError);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(refunds))).toHaveLength(0);
    expect(await ledgerFor(s.tenantId)).toHaveLength(0);
  });

  it("a split refund issues only the store-credit part", async () => {
    const s = await paidSale();
    await issueRefund(s.actor, {
      orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
      payments: [{ method: "cash", amount: 50 }, { method: "store_credit", amount: 20 }], creditPhone: "01099998888",
    });
    expect((await getPhoneBalance(s.tenantId, "01099998888"))?.balance.creditMinor).toBe(2000);
  });

  it("without store credit switched on, a store_credit refund is what it always was: a label, no balance", async () => {
    const s = await paidSale({ credit: false });
    await issueRefund(s.actor, {
      orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
      payments: [{ method: "store_credit", amount: s.total }],
    });
    const pays = await withTenant(s.tenantId, (tx) => tx.select().from(refundPayments));
    expect(pays.map((p) => p.method)).toEqual(["store_credit"]);
    expect(await ledgerFor(s.tenantId)).toHaveLength(0);
  });

  it("points can never be refunded on a sale that did not spend them", async () => {
    const s = await paidSale();
    await expect(issueRefund(s.actor, {
      orderId: s.receipt.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r-1",
      payments: [{ method: "points", amount: 10 }],
    })).rejects.toBeInstanceOf(RefundLoyaltySplitError);
    const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(refunds).where(eq(refunds.orderId, s.receipt.orderId)));
    expect(o).toBeUndefined();
  });
});

describe("a till cannot tender a balance by naming the method", () => {
  it("refuses a store_credit or points tender on a live sale", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
    for (const method of ["store_credit", "points"] as const) {
      await expect(recordSale(s.ctx, {
        clientOrderId: `sale-${method}`,
        lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
        expectedTotal: total,
        payments: [{ clientPaymentId: "pay-1", method: method as unknown as "cash", amount: total }],
      })).rejects.toThrow(/Unknown tender method/);
    }
  });
});
