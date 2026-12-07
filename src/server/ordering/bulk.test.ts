import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { upsertOfflineMethod } from "@/server/payments/offline/methods";
import { placeOrder, getOrder, transitionStatus } from "./service";
import { orderStatusEvents } from "./schema";
import { bulkTransitionStatus, BULK_TRANSITION_LIMIT } from "./bulk";
import { BulkLimitExceededError, PosSaleNotReversibleHereError } from "./errors";
import { onHand } from "@/server/inventory/service";
import { seedFinishedGood } from "@/server/inventory/test-helpers";
import { seedOrderingTenant, type OrderingFixture } from "./test-helpers";

async function place(f: OrderingFixture, extra: Partial<Parameters<typeof placeOrder>[1]> = {}) {
  return placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
    lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }], ...extra,
  });
}

describe("bulkTransitionStatus", () => {
  it("applies the transition to every order, each with its own status event and audit event", async () => {
    const f = await seedOrderingTenant("bulk-ok");
    const a = await place(f);
    const b = await place(f);
    const c = await place(f);

    const res = await bulkTransitionStatus(f.tenantId, [a.orderId, b.orderId, c.orderId], "confirmed", f.userId);

    expect(res.refused).toEqual([]);
    expect(res.succeeded.map((s) => s.orderNumber).sort()).toEqual([1, 2, 3]);
    for (const o of [a, b, c]) {
      expect((await getOrder(f.tenantId, o.orderId)).status).toBe("confirmed");
      const events = await withTenant(f.tenantId, (tx) => tx.select().from(orderStatusEvents)
        .where(and(eq(orderStatusEvents.orderId, o.orderId), eq(orderStatusEvents.toStatus, "confirmed"))));
      expect(events).toHaveLength(1);
      expect(events[0].changedByUserId).toBe(f.userId);
      const audits = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents)
        .where(and(eq(auditEvents.entityId, o.orderId), eq(auditEvents.action, "order.status_changed"))));
      expect(audits).toHaveLength(1);
    }
  });

  it("a refused order does not stop the others, and the result says which and why", async () => {
    const f = await seedOrderingTenant("bulk-mixed");
    const a = await place(f);
    const already = await place(f);
    await transitionStatus(f.tenantId, already.orderId, "confirmed", f.userId); // confirmed → confirmed is illegal
    const c = await place(f);
    const missing = "00000000-0000-4000-8000-000000000000";

    const res = await bulkTransitionStatus(f.tenantId, [a.orderId, already.orderId, missing, c.orderId], "confirmed", f.userId);

    expect(res.succeeded.map((s) => s.orderId)).toEqual([a.orderId, c.orderId]);
    expect(res.refused).toEqual([
      { orderId: already.orderId, orderNumber: 2, code: "invalid_transition", message: expect.stringMatching(/confirmed/) },
      { orderId: missing, orderNumber: null, code: "order_not_found", message: expect.stringMatching(/not found/i) },
    ]);
    expect((await getOrder(f.tenantId, c.orderId)).status).toBe("confirmed");
  });

  it("reports the unverified-payment gate per order instead of failing the batch", async () => {
    const f = await seedOrderingTenant("bulk-pay");
    await upsertOfflineMethod(f.tenantId, { type: "vodafone_cash", label: "Vodafone Cash", enabled: true, payToDetail: "01000000000" });
    const cash = await place(f);
    const unverified = await place(f, { paymentMethod: "vodafone_cash", paymentReference: "VF-1" });
    for (const o of [cash, unverified]) {
      await transitionStatus(f.tenantId, o.orderId, "confirmed", f.userId);
      await transitionStatus(f.tenantId, o.orderId, "preparing", f.userId);
    }

    const res = await bulkTransitionStatus(f.tenantId, [cash.orderId, unverified.orderId], "ready", f.userId);

    expect(res.succeeded.map((s) => s.orderId)).toEqual([cash.orderId]);
    expect(res.refused).toEqual([
      { orderId: unverified.orderId, orderNumber: 2, code: "payment_not_verified", message: expect.stringMatching(/payment unverified/i) },
    ]);
  });

  it("records the reason on a bulk cancel", async () => {
    const f = await seedOrderingTenant("bulk-cancel");
    const a = await place(f);
    const b = await place(f);
    const res = await bulkTransitionStatus(f.tenantId, [a.orderId, b.orderId], "cancelled", f.userId, "Closed early");
    expect(res.succeeded).toHaveLength(2);
    const detail = await getOrder(f.tenantId, b.orderId);
    expect(detail.status).toBe("cancelled");
    expect(detail.cancelReason).toBe("Closed early");
  });

  it("collapses duplicate ids to one attempt", async () => {
    const f = await seedOrderingTenant("bulk-dup");
    const a = await place(f);
    const res = await bulkTransitionStatus(f.tenantId, [a.orderId, a.orderId, a.orderId], "confirmed", f.userId);
    expect(res.succeeded).toHaveLength(1);
    expect(res.refused).toEqual([]);
  });

  it("refuses a batch over the cap outright, changing nothing", async () => {
    const f = await seedOrderingTenant("bulk-cap");
    const a = await place(f);
    const ids = [a.orderId, ...Array.from({ length: BULK_TRANSITION_LIMIT }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)];
    await expect(bulkTransitionStatus(f.tenantId, ids, "confirmed", f.userId)).rejects.toBeInstanceOf(BulkLimitExceededError);
    expect((await getOrder(f.tenantId, a.orderId)).status).toBe("pending");
  });

  it("refuses a POS sale in a bulk cancel or reject — no status change and no restock", async () => {
    const f = await seedOrderingTenant("bulk-pos");
    const web = await place(f);
    const till = await place(f, { channel: "pos", customerPhone: "000000000", cashierUserId: f.userId });

    for (const to of ["cancelled", "rejected"] as const) {
      const res = await bulkTransitionStatus(f.tenantId, [till.orderId], to, f.userId, "Closed early");
      expect(res.succeeded).toEqual([]);
      expect(res.refused).toEqual([
        { orderId: till.orderId, orderNumber: 2, code: "pos_sale_not_reversible_here", message: expect.stringMatching(/till/i) },
      ]);
    }
    const res = await bulkTransitionStatus(f.tenantId, [web.orderId, till.orderId], "cancelled", f.userId);
    expect(res.succeeded.map((s) => s.orderId)).toEqual([web.orderId]);
    expect((await getOrder(f.tenantId, till.orderId)).status).toBe("pending");
    const events = await withTenant(f.tenantId, (tx) => tx.select().from(orderStatusEvents)
      .where(eq(orderStatusEvents.orderId, till.orderId)));
    expect(events.map((e) => e.toStatus)).toEqual(["pending"]);
  });

  it("cannot touch another tenant's order", async () => {
    const a = await seedOrderingTenant("bulk-iso-a");
    const b = await seedOrderingTenant("bulk-iso-b");
    const theirs = await place(b);
    const res = await bulkTransitionStatus(a.tenantId, [theirs.orderId], "confirmed", a.userId);
    expect(res.succeeded).toEqual([]);
    expect(res.refused[0].code).toBe("order_not_found");
    expect((await getOrder(b.tenantId, theirs.orderId)).status).toBe("pending");
  });
});

describe("transitionStatus — a POS sale is reversed only at the till", () => {
  async function tillSaleWithStock(slug: string) {
    const f = await seedOrderingTenant(slug);
    const { itemId, locationId } = await seedFinishedGood(f.tenantId, { branchId: f.branchId, productId: f.productId, onHand: 10 });
    const till = await place(f, { channel: "pos", customerPhone: "000000000", cashierUserId: f.userId });
    expect(await onHand(f.tenantId, itemId, locationId)).toBe(9);
    return { f, till, stock: () => onHand(f.tenantId, itemId, locationId) };
  }

  it("refuses a dashboard cancel or reject of a POS sale and leaves its stock deducted", async () => {
    const { f, till, stock } = await tillSaleWithStock("tr-pos-dash");
    for (const to of ["cancelled", "rejected"] as const) {
      await expect(transitionStatus(f.tenantId, till.orderId, to, f.userId, "mistake"))
        .rejects.toBeInstanceOf(PosSaleNotReversibleHereError);
    }
    expect((await getOrder(f.tenantId, till.orderId)).status).toBe("pending");
    expect(await stock()).toBe(9);
  });

  it("still lets the till itself move its own sale (POS behaviour unchanged)", async () => {
    const { f, till } = await tillSaleWithStock("tr-pos-till");
    const updated = await transitionStatus(f.tenantId, till.orderId, "cancelled", f.userId, "POS", { origin: "pos" });
    expect(updated.status).toBe("cancelled");
  });
});
