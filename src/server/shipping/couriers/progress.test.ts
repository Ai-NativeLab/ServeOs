import { describe, it, expect, beforeEach } from "vitest";
import { asc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { whatsappStatusQueue } from "@/server/whatsapp/schema";
import { orders, orderStatusEvents } from "@/server/ordering/schema";
import { getOrder } from "@/server/ordering/service";
import { applyCourierEvent, orderStatusForMilestone } from "./progress";
import { shipments, shipmentEvents } from "./schema";
import { useCourierKey } from "./test-helpers";
import { shippedOrder, storeWithShippedOrder } from "./test-orders";
import type { CourierEvent, Milestone } from "./types";

let seq = 0;
const ev = (tracking: string, code: string, milestone: Milestone | null, at: string, over: Partial<CourierEvent> = {}): CourierEvent => ({
  trackingNumber: tracking, code, text: null, milestone, occurredAt: new Date(at), dedupeKey: `k${++seq}`, raw: { code }, ...over,
});

describe("orderStatusForMilestone", () => {
  it("maps every milestone and leaves unknown ones alone", () => {
    expect(orderStatusForMilestone("awaiting_pickup")).toBe("awaiting_pickup");
    for (const m of ["picked_up", "in_transit", "out_for_delivery", "delivery_failed"] as const) expect(orderStatusForMilestone(m)).toBe("in_delivery");
    expect(orderStatusForMilestone("delivered")).toBe("delivered");
    expect(orderStatusForMilestone("returning")).toBe("returning");
    expect(orderStatusForMilestone("returned")).toBe("returned");
    expect(orderStatusForMilestone("cancelled")).toBe("cancelled");
    expect(orderStatusForMilestone(null)).toBeNull();
  });
});

describe("applyCourierEvent", () => {
  beforeEach(() => useCourierKey());

  it("moves an order from awaiting pickup to delivered through courier updates alone, with history, audit and one message per milestone", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-happy", { channel: "whatsapp" });
    expect((await applyCourierEvent(tenantId, "fake", ev(tracking, "picked_up", "picked_up", "2026-12-01T10:00:00Z"), "webhook")).outcome).toBe("applied");
    expect((await applyCourierEvent(tenantId, "fake", ev(tracking, "in_transit", "in_transit", "2026-12-01T12:00:00Z"), "webhook")).outcome).toBe("stored");
    await applyCourierEvent(tenantId, "fake", ev(tracking, "out_for_delivery", "out_for_delivery", "2026-12-02T08:00:00Z"), "webhook");
    const done = await applyCourierEvent(tenantId, "fake", ev(tracking, "delivered", "delivered", "2026-12-02T13:00:00Z"), "webhook");
    expect(done).toMatchObject({ outcome: "applied", orderStatus: "delivered" });

    const order = await getOrder(tenantId, orderId);
    expect(order.status).toBe("delivered");
    expect(order.events.map((e) => `${e.fromStatus}→${e.toStatus}`).slice(-2)).toEqual(["awaiting_pickup→in_delivery", "in_delivery→delivered"]);
    expect(order.events.at(-1)).toMatchObject({ changedByUserId: null, reason: "courier:fake:delivered" });

    const [s] = await withTenant(tenantId, (tx) => tx.select().from(shipments));
    expect(s).toMatchObject({ milestone: "delivered", courierStatus: "delivered", codCollected: true });
    expect(s.pickedUpAt?.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(s.deliveredAt?.toISOString()).toBe("2026-12-02T13:00:00.000Z");
    expect(Object.keys(s.notified).sort()).toEqual(["delivered", "out_for_delivery", "shipped"]);

    const msgs = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue).orderBy(asc(whatsappStatusQueue.createdAt)));
    expect(msgs.map((m) => m.body)).toEqual([
      expect.stringContaining("has been shipped"), expect.stringContaining("out for delivery"), expect.stringContaining("has been delivered"),
    ]);

    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.entityId, orderId)));
    const courierMoves = audits.filter((a) => a.action === "order.status_changed" && (a.metadata as { courier?: string }).courier === "fake");
    expect(courierMoves).toHaveLength(2);
    expect(courierMoves.every((a) => a.actorType === "system" && a.actorUserId === null)).toBe(true);
  });

  it("is idempotent: a redelivered event (same dedupe key) changes nothing", async () => {
    const { tenantId, tracking } = await shippedOrder("prog-dupe");
    const e = ev(tracking, "picked_up", "picked_up", "2026-12-01T10:00:00Z", { dedupeKey: "same" });
    expect((await applyCourierEvent(tenantId, "fake", e, "webhook")).outcome).toBe("applied");
    expect((await applyCourierEvent(tenantId, "fake", e, "webhook")).outcome).toBe("duplicate");
    expect(await withTenant(tenantId, (tx) => tx.select().from(shipmentEvents))).toHaveLength(1);
  });

  it("is order-safe: an older event arriving late is stored but never rolls the shipment or the order back", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-stale");
    await applyCourierEvent(tenantId, "fake", ev(tracking, "delivered", "delivered", "2026-12-02T13:00:00Z"), "webhook");
    const late = await applyCourierEvent(tenantId, "fake", ev(tracking, "out_for_delivery", "out_for_delivery", "2026-12-02T08:00:00Z"), "webhook");
    expect(late.outcome).toBe("stale");
    expect((await getOrder(tenantId, orderId)).status).toBe("delivered");
    const [s] = await withTenant(tenantId, (tx) => tx.select().from(shipments));
    expect(s.courierStatus).toBe("delivered");
    const rows = await withTenant(tenantId, (tx) => tx.select().from(shipmentEvents));
    expect(rows.map((r) => [r.courierStatus, r.applied]).sort()).toEqual([["delivered", true], ["out_for_delivery", false]]);
  });

  it("stores an unknown courier status raw on the shipment and does not move the order", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-unknown");
    const r = await applyCourierEvent(tenantId, "fake", ev(tracking, "LOST_IN_SPACE", null, "2026-12-01T10:00:00Z", { text: "Courier says: lost" }), "webhook");
    expect(r.outcome).toBe("stored");
    expect((await getOrder(tenantId, orderId)).status).toBe("awaiting_pickup");
    const [s] = await withTenant(tenantId, (tx) => tx.select().from(shipments));
    expect(s).toMatchObject({ courierStatus: "LOST_IN_SPACE", courierStatusText: "Courier says: lost", milestone: null });
  });

  it("an event for a tracking number the tenant does not own is kept and applies to nothing", async () => {
    const { tenantId } = await shippedOrder("prog-foreign");
    expect((await applyCourierEvent(tenantId, "fake", ev("NOT-OURS", "delivered", "delivered", "2026-12-01T10:00:00Z"), "webhook")).outcome).toBe("unknown_shipment");
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(shipmentEvents));
    expect(row).toMatchObject({ shipmentId: null, trackingNumber: "NOT-OURS" });
  });

  it("a return goes through returning to returned (two history rows) even when the courier only reports the end", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-return");
    await applyCourierEvent(tenantId, "fake", ev(tracking, "picked_up", "picked_up", "2026-12-01T10:00:00Z"), "webhook");
    await applyCourierEvent(tenantId, "fake", ev(tracking, "returned", "returned", "2026-12-05T10:00:00Z"), "webhook");
    const order = await getOrder(tenantId, orderId);
    expect(order.status).toBe("returned");
    expect(order.events.map((e) => e.toStatus).slice(-2)).toEqual(["returning", "returned"]);
    const [s] = await withTenant(tenantId, (tx) => tx.select().from(shipments));
    expect(s).toMatchObject({ codCollected: false });
  });

  it("courier cancellation cancels an order only while it waits for pickup; after pickup the parcel is coming back", async () => {
    const a = await shippedOrder("prog-cancel-a");
    await applyCourierEvent(a.tenantId, "fake", ev(a.tracking, "cancelled", "cancelled", "2026-12-01T10:00:00Z"), "webhook");
    expect((await getOrder(a.tenantId, a.orderId)).status).toBe("cancelled");

    const b = await shippedOrder("prog-cancel-b");
    await applyCourierEvent(b.tenantId, "fake", ev(b.tracking, "picked_up", "picked_up", "2026-12-01T10:00:00Z"), "webhook");
    await applyCourierEvent(b.tenantId, "fake", ev(b.tracking, "cancelled", "cancelled", "2026-12-01T11:00:00Z"), "webhook");
    // Review item 1: it used to stay `in_delivery` forever (and polling stopped,
    // the milestone being terminal). The parcel is out of the store, so it is returning.
    expect((await getOrder(b.tenantId, b.orderId)).status).toBe("returning");
  });

  it("never dates an event to 1970 or the far future; a future-stamped event cannot make later real events stale (review item 2)", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-clamp");
    const now = Date.now();
    await applyCourierEvent(tenantId, "fake", ev(tracking, "picked_up", "picked_up", "2099-01-01T00:00:00Z"), "webhook");
    let [s] = await withTenant(tenantId, (tx) => tx.select().from(shipments));
    expect(s.courierStatusAt!.getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    const r = await applyCourierEvent(tenantId, "fake", ev(tracking, "delivered", "delivered", new Date(now + 60_000).toISOString()), "webhook");
    expect(r.outcome).toBe("applied");
    expect((await getOrder(tenantId, orderId)).status).toBe("delivered");

    const other = await shippedOrder("prog-clamp-1970");
    await applyCourierEvent(other.tenantId, "fake", ev(other.tracking, "picked_up", "picked_up", "1970-01-21T00:00:00Z"), "webhook");
    [s] = await withTenant(other.tenantId, (tx) => tx.select().from(shipments));
    expect(s.pickedUpAt!.getFullYear()).toBeGreaterThan(2000);
    const rows = await withTenant(other.tenantId, (tx) => tx.select().from(shipmentEvents));
    expect(rows[0].occurredAt.getFullYear()).toBeGreaterThan(2000);
  });

  it("a cancelled shipment's late events move nothing", async () => {
    const { tenantId, orderId, tracking } = await shippedOrder("prog-cancelled-ship");
    await withTenant(tenantId, (tx) => tx.update(shipments).set({ state: "cancelled" }));
    await withTenant(tenantId, (tx) => tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, orderId)));
    await applyCourierEvent(tenantId, "fake", ev(tracking, "delivered", "delivered", "2026-12-02T10:00:00Z"), "webhook");
    expect((await getOrder(tenantId, orderId)).status).toBe("cancelled");
    expect(await withTenant(tenantId, (tx) => tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.toStatus, "delivered")))).toHaveLength(0);
  });
});

describe("manual transitions cannot touch courier states (S6)", () => {
  beforeEach(() => useCourierKey());

  it("the dashboard can neither send an order into a courier state nor move one out of it", async () => {
    const { transitionStatus } = await import("@/server/ordering/service");
    const { InvalidTransitionError } = await import("@/server/ordering/errors");
    const s = await shippedOrder("prog-manual");
    for (const to of ["in_delivery", "delivered", "cancelled", "completed", "out_for_delivery"] as const) {
      await expect(transitionStatus(s.tenantId, s.orderId, to, s.ownerId), to).rejects.toThrow(InvalidTransitionError);
    }
    const t = await storeWithShippedOrder("prog-manual-ready");
    await transitionStatus(t.tenantId, t.orderId, "confirmed", t.ownerId);
    await expect(transitionStatus(t.tenantId, t.orderId, "awaiting_pickup", t.ownerId)).rejects.toThrow(InvalidTransitionError);
  });
});
