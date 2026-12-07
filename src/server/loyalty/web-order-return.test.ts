import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { issueRefund } from "@/server/pos/refund";
import { PosRefundError } from "@/server/pos/errors";
import { adjustLoyaltyBalance, getCustomerLoyalty, previewWebOrderReturn, returnWebOrderLoyalty } from "./service";
import { LoyaltyValidationError } from "./errors";
import { seedLoyaltyStore, seedCustomer, webOrder, ledgerFor } from "./test-support";

/**
 * Review #4: a web order paid with credit or points cannot be refunded —
 * this base has no refund path for web orders (the refund ceiling is the
 * till's tenders, and a web order has none). The dashboard instead offers
 * "return credit/points to the customer" for a cancelled, rejected or
 * returned (completed) web order: an audited ledger entry linked to the order.
 */

const PHONE = "01012345678";

async function paidWithBalance(slug: string) {
  const s = await seedLoyaltyStore(slug);
  const c = await seedCustomer(s.tenantId, PHONE);
  await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "points", amount: 800, reason: "welcome" });
  await adjustLoyaltyBalance(s.actor, { phone: PHONE, currency: "credit", amount: 20, reason: "welcome" });
  // total 100.00 → 500 points (50.00) then 20.00 credit; 30.00 paid in cash at pickup.
  const res = await placeOrder(s.tenantId, webOrder(s.branchId, s.productId, 1, {
    customerId: c.id, loyalty: { usePoints: true, useCredit: true, expectedPoints: 500, expectedCredit: 20 },
  }));
  const manager = { tenantId: s.tenantId, actorUserId: s.owner.id, permissions: ROLE_PERMISSIONS.owner };
  const advance = async (...to: Array<"confirmed" | "preparing" | "ready" | "completed" | "cancelled">) => {
    for (const t of to) await transitionStatus(s.tenantId, res.orderId, t, s.owner.id);
  };
  return { ...s, c, orderId: res.orderId, manager, advance };
}

describe("returning a web order's credit and points (review #4)", () => {
  it("the base has no refund for a web order: issueRefund refuses it", async () => {
    const s = await paidWithBalance("wr-gap");
    await s.advance("confirmed", "preparing", "ready", "completed");
    await expect(issueRefund({ tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.owner.id, permissions: ROLE_PERMISSIONS.owner }, {
      orderId: s.orderId, kind: "full", lines: [], reasonCode: "customer_changed_mind", clientRefundId: "r", payments: [{ method: "store_credit", amount: 20 }],
    })).rejects.toBeInstanceOf(PosRefundError);
  });

  it("a returned (completed) web order gives back its credit and points and reverses what it earned, once, audited and linked to the order", async () => {
    const s = await paidWithBalance("wr-return");
    await s.advance("confirmed", "preparing", "ready", "completed");
    // 800 − 500 + 3 earned on the 30.00 paid in cash
    expect((await getCustomerLoyalty(s.tenantId, s.c.id))?.balance).toMatchObject({ points: 303, creditMinor: 0 });
    expect(await previewWebOrderReturn(s.tenantId, s.orderId)).toEqual({ credit: 20, points: 500, pointsValue: 50, pointsToReverse: 3 });

    await returnWebOrderLoyalty(s.manager, s.orderId, "goods came back");
    expect((await getCustomerLoyalty(s.tenantId, s.c.id))?.balance).toMatchObject({ points: 800, creditMinor: 2000 });
    const returns = (await ledgerFor(s.tenantId, s.orderId)).filter((r) => r.entryType === "return" || r.entryType === "reverse");
    expect(returns.map((r) => [r.currency, r.entryType, r.amount]).sort()).toEqual([
      ["credit", "return", "20.00"], ["points", "return", "500"], ["points", "reverse", "-3"],
    ]);
    const [event] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, "loyalty.returned")));
    expect(event).toMatchObject({ entityType: "order", entityId: s.orderId });
    expect(event.metadata).toMatchObject({ reason: "goods came back", credit: "20.00", points: 500 });

    expect(await previewWebOrderReturn(s.tenantId, s.orderId)).toBeNull();
    await expect(returnWebOrderLoyalty(s.manager, s.orderId, "again")).rejects.toBeInstanceOf(LoyaltyValidationError);
  });

  it("a cancelled web order already gave everything back: nothing is offered", async () => {
    const s = await paidWithBalance("wr-cancel");
    await s.advance("cancelled");
    expect(await previewWebOrderReturn(s.tenantId, s.orderId)).toBeNull();
  });

  it("an order still in progress, or a reason missing, or no loyalty:manage, is refused", async () => {
    const s = await paidWithBalance("wr-refuse");
    await s.advance("confirmed");
    expect(await previewWebOrderReturn(s.tenantId, s.orderId)).toBeNull();
    await expect(returnWebOrderLoyalty(s.manager, s.orderId, "x")).rejects.toBeInstanceOf(LoyaltyValidationError);
    await s.advance("preparing", "ready", "completed");
    await expect(returnWebOrderLoyalty(s.manager, s.orderId, "  ")).rejects.toBeInstanceOf(LoyaltyValidationError);
    await expect(returnWebOrderLoyalty({ ...s.manager, permissions: ROLE_PERMISSIONS.staff }, s.orderId, "x")).rejects.toBeInstanceOf(LoyaltyValidationError);
  });
});
