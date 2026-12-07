import { describe, it, expect, beforeEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { etaSubmissions } from "@/server/fiscal/schema";
import { enqueueFiscalDocument } from "@/server/fiscal/enqueue";
import { reconcileMissingReceipts } from "@/server/fiscal/finalize";
import { onHand } from "@/server/inventory/service";
import { getOrder, markPaid } from "@/server/ordering/service";
import { InvalidTransitionError } from "@/server/ordering/errors";
import { orders } from "@/server/ordering/schema";
import { getRevenueTrend } from "@/server/analytics/service";
import { issueRefund } from "@/server/pos/refund";
import { refundLines } from "@/server/pos/refund-schema";
import { products } from "@/server/catalog/schema";
import { PosRefundError } from "@/server/pos/errors";
import { activateFiscal } from "@/server/pos/test-helpers";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { applyCourierEvent } from "./progress";
import { refundOwedFor } from "./returns";
import { shipments } from "./schema";
import { useCourierKey } from "./test-helpers";
import { shippedOrder } from "./test-orders";
import type { Milestone } from "./types";

let n = 0;
/** One second after the tenant's ETA activation, by the database's clock: the sweep's floor is that row's created_at. */
const afterActivation = (tenantId: string) =>
  sql`(SELECT created_at + interval '1 second' FROM eta_tenant_config WHERE tenant_id = ${tenantId})`;
const courier = (tenantId: string, tracking: string, m: Milestone, at: string) =>
  applyCourierEvent(tenantId, "fake", { trackingNumber: tracking, code: m, text: null, milestone: m, occurredAt: new Date(at), dedupeKey: `r${++n}`, raw: {} }, "webhook");

async function refuseAndReturn(tenantId: string, tracking: string) {
  await courier(tenantId, tracking, "picked_up", "2026-12-01T10:00:00Z");
  await courier(tenantId, tracking, "delivery_failed", "2026-12-02T10:00:00Z");
  await courier(tenantId, tracking, "returning", "2026-12-03T10:00:00Z");
  await courier(tenantId, tracking, "returned", "2026-12-05T10:00:00Z");
}

describe("courier returns (S6, D7)", () => {
  beforeEach(() => useCourierKey());

  it("a refused cash-on-delivery parcel returns to stock, stays unpaid, cannot be marked paid, and leaves revenue", async () => {
    const s = await shippedOrder("ret-cod", { quantity: 2, stock: 3 });
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(1);
    const before = await getRevenueTrend(s.tenantId, 30);
    expect(before.reduce((t, d) => t + d.orderCount, 0)).toBe(1);

    await refuseAndReturn(s.tenantId, s.tracking);
    const order = await getOrder(s.tenantId, s.orderId);
    expect(order.status).toBe("returned");
    expect(order.events.map((e) => e.toStatus).slice(-2)).toEqual(["returning", "returned"]);
    expect(order.paymentStatus).toBe("unpaid");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(3);
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship.codCollected).toBe(false);
    await expect(markPaid(s.tenantId, s.orderId, s.ownerId)).rejects.toThrow(InvalidTransitionError);
    expect((await getRevenueTrend(s.tenantId, 30)).reduce((t, d) => t + d.orderCount, 0)).toBe(0);

    const [audit] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "order.returned")));
    expect(audit).toMatchObject({ entityId: s.orderId, actorType: "system" });
    expect(audit.metadata).toMatchObject({ restocked: true, paymentStatus: "unpaid", refundOwed: null });
    expect(refundOwedFor(order)).toBeNull();
  });

  it("a redelivered 'returned' event does not restock twice", async () => {
    const s = await shippedOrder("ret-twice", { quantity: 1, stock: 2 });
    await refuseAndReturn(s.tenantId, s.tracking);
    await courier(s.tenantId, s.tracking, "returned", "2026-12-06T10:00:00Z");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(2);
  });

  it("an unpaid returned order on a fiscal tenant had no e-receipt and gets no return document", async () => {
    const s = await shippedOrder("ret-fiscal-cod");
    await activateFiscal(s.tenantId);
    // Placed AFTER activation, so only the unpaid rule — not the activation floor — can skip it.
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ placedAt: afterActivation(s.tenantId) }).where(eq(orders.id, s.orderId)));
    await refuseAndReturn(s.tenantId, s.tracking);
    // The reconciliation sweep that files online receipts skips unpaid orders.
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: -60_000 });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions))).toEqual([]);
  });

  it("(control for the test above) the same sweep DOES adopt a paid order placed after activation", async () => {
    const s = await shippedOrder("ret-fiscal-control", { paymentStatus: "paid" });
    await activateFiscal(s.tenantId);
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ placedAt: afterActivation(s.tenantId) }).where(eq(orders.id, s.orderId)));
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: -60_000 });
    expect((await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions))).map((r) => r.docType)).toEqual(["e_receipt"]);
  });

  it("a prepaid returned order is not refunded automatically: the owner is told a refund is owed, and recording it issues the return receipt", async () => {
    const s = await shippedOrder("ret-prepaid", { paymentStatus: "paid" });
    await activateFiscal(s.tenantId);
    await enqueueFiscalDocument({ tenantId: s.tenantId }, { docType: "e_receipt", orderId: s.orderId });
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship.codAmount).toBe("0.00");

    await refuseAndReturn(s.tenantId, s.tracking);
    let order = await getOrder(s.tenantId, s.orderId);
    expect(order).toMatchObject({ status: "returned", paymentStatus: "paid" });
    expect(refundOwedFor(order)).toBe(Number(order.total).toFixed(2));
    const alerts = await withTenant(s.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, s.orderId)));
    expect(alerts.map((a) => a.title)).toEqual([expect.stringContaining("Refund owed")]);
    // Nothing fiscal happens until someone actually refunds.
    expect((await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions))).map((r) => r.docType)).toEqual(["e_receipt"]);

    const refund = await issueRefund(
      { tenantId: s.tenantId, branchId: s.branch.id, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner },
      { orderId: s.orderId, kind: "full", lines: [], payments: [{ method: "other", amount: Number(order.total), reference: "InstaPay back to customer" }],
        reasonCode: "other", reasonText: "Returned by courier", clientRefundId: "courier-return" },
    );
    order = await getOrder(s.tenantId, s.orderId);
    expect(order.paymentStatus).toBe("refunded");
    const docs = await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions).where(eq(etaSubmissions.refundId, refund.refundId)));
    expect(docs).toEqual([expect.objectContaining({ docType: "return_receipt", status: "pending" })]);
    expect(refundOwedFor(order)).toBeNull();
  });

  it("a PAID order the courier returned gets no new e-receipt from the reconciliation sweep (review item 3)", async () => {
    const s = await shippedOrder("ret-fiscal-paid", { paymentStatus: "paid" });
    await activateFiscal(s.tenantId);
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ placedAt: afterActivation(s.tenantId) }).where(eq(orders.id, s.orderId)));
    await refuseAndReturn(s.tenantId, s.tracking);
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: -60_000 });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions))).toEqual([]);
  });

  it("refunding a returned order never restocks again, whatever the request says (review item 4)", async () => {
    const s = await shippedOrder("ret-no-double-restock", { paymentStatus: "paid", quantity: 1, stock: 4 });
    await withTenant(s.tenantId, (tx) => tx.update(products).set({ trackStock: true }).where(eq(products.id, s.shirt.id)));
    await refuseAndReturn(s.tenantId, s.tracking);
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(4);
    // The product's stock count as the return left it (the ledger projects onto it).
    const [afterReturn] = await withTenant(s.tenantId, (tx) => tx.select().from(products).where(eq(products.id, s.shirt.id)));
    const order = await getOrder(s.tenantId, s.orderId);
    await issueRefund(
      { tenantId: s.tenantId, branchId: s.branch.id, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner },
      { orderId: s.orderId, kind: "full", lines: [{ orderItemId: order.items[0].id, quantity: 1, amount: Number(order.total), restock: true }],
        payments: [{ method: "other", amount: Number(order.total), reference: "InstaPay" }], reasonCode: "other", clientRefundId: "ret-restock" },
    );
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(4);
    const [p] = await withTenant(s.tenantId, (tx) => tx.select().from(products).where(eq(products.id, s.shirt.id)));
    expect(p.stockQuantity).toBe(afterReturn.stockQuantity);
    const lines = await withTenant(s.tenantId, (tx) => tx.select().from(refundLines));
    expect(lines.map((l) => l.restock)).toEqual([false]);
  });

  it("the returned-order ceiling applies only to returned orders: a paid online order still has nothing refundable", async () => {
    const s = await shippedOrder("ret-ceiling", { paymentStatus: "paid" });
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ status: "delivered" }).where(and(eq(orders.id, s.orderId))));
    await expect(issueRefund(
      { tenantId: s.tenantId, branchId: s.branch.id, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner },
      { orderId: s.orderId, kind: "full", lines: [], payments: [{ method: "other", amount: 1 }], reasonCode: "other", clientRefundId: "x" },
    )).rejects.toThrow(PosRefundError);
  });
});
