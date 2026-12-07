import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notifications } from "@/server/notifications/schema";
import { onHand } from "@/server/inventory/service";
import { getOrder } from "@/server/ordering/service";
import { disconnectCourier } from "./accounts";
import { FakeCourier } from "./fake";
import { applyCourierEvent } from "./progress";
import { shipments } from "./schema";
import { cancelShipmentAndOrder } from "./send";
import { useCourierKey } from "./test-helpers";
import { shippedOrder } from "./test-orders";
import type { Milestone } from "./types";

let n = 0;
const courier = (tenantId: string, tracking: string, m: Milestone, at: string) =>
  applyCourierEvent(tenantId, "fake", { trackingNumber: tracking, code: m, text: null, milestone: m, occurredAt: new Date(at), dedupeKey: `c${++n}`, raw: {} }, "webhook");
const audit = (userId: string) => ({ actorUserId: userId, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" });
const alertsFor = (tenantId: string, orderId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, orderId)));

describe("courier cancellation goes through the staff cancellation path (review item 1)", () => {
  beforeEach(() => useCourierKey());

  it("a courier cancellation before pickup returns the stock exactly once and closes the shipment", async () => {
    const s = await shippedOrder("cxl-stock", { quantity: 2, stock: 5 });
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(3);

    await courier(s.tenantId, s.tracking, "cancelled", "2026-12-01T10:00:00Z");
    const order = await getOrder(s.tenantId, s.orderId);
    expect(order).toMatchObject({ status: "cancelled", cancelReason: "cancelled_by_courier" });
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(5);
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship).toMatchObject({ state: "cancelled", milestone: "cancelled" });

    // A redelivered (or second, different) cancellation restocks nothing more.
    await courier(s.tenantId, s.tracking, "cancelled", "2026-12-01T11:00:00Z");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(5);
    const [evt] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "shipment.cancelled")));
    expect(evt).toMatchObject({ entityId: s.orderId, actorType: "system" });
    expect(evt.metadata).toMatchObject({ by: "courier", restocked: true });
  });

  it("a prepaid order the courier cancels tells the owner a refund is owed; a cash-on-delivery one does not", async () => {
    const paid = await shippedOrder("cxl-prepaid", { paymentStatus: "paid" });
    await courier(paid.tenantId, paid.tracking, "cancelled", "2026-12-01T10:00:00Z");
    expect((await alertsFor(paid.tenantId, paid.orderId)).map((a) => a.title)).toEqual([expect.stringContaining("Refund owed")]);

    const cod = await shippedOrder("cxl-cod");
    await courier(cod.tenantId, cod.tracking, "cancelled", "2026-12-01T10:00:00Z");
    expect(await alertsFor(cod.tenantId, cod.orderId)).toEqual([]);
  });

  it("the staff cancellation gives the same prepaid notice and restocks once", async () => {
    const s = await shippedOrder("cxl-staff-prepaid", { paymentStatus: "paid", quantity: 1, stock: 2 });
    await cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId));
    expect(FakeCourier.cancelled.has(s.tracking)).toBe(true);
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(2);
    expect((await alertsFor(s.tenantId, s.orderId)).map((a) => a.title)).toEqual([expect.stringContaining("Refund owed")]);
    // The courier then confirms the cancellation we asked for: nothing changes again.
    await courier(s.tenantId, s.tracking, "cancelled", "2026-12-01T12:00:00Z");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(2);
    expect(await alertsFor(s.tenantId, s.orderId)).toHaveLength(1);
  });

  it("a cancellation after pickup does not strand the order: it is on its way back (returning) and keeps syncing", async () => {
    const s = await shippedOrder("cxl-in-delivery", { quantity: 1, stock: 2 });
    await courier(s.tenantId, s.tracking, "picked_up", "2026-12-01T10:00:00Z");
    await courier(s.tenantId, s.tracking, "cancelled", "2026-12-01T11:00:00Z");
    let order = await getOrder(s.tenantId, s.orderId);
    expect(order.status).toBe("returning");
    // Stock is not back until the parcel is.
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(1);
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship.state).toBe("active");

    await courier(s.tenantId, s.tracking, "returned", "2026-12-03T10:00:00Z");
    order = await getOrder(s.tenantId, s.orderId);
    expect(order.status).toBe("returned");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(2);
  });

  it("never tells the customer 'delivered' for an order the courier cancelled (review item 9)", async () => {
    const s = await shippedOrder("cxl-no-delivered-msg", { channel: "whatsapp" });
    await courier(s.tenantId, s.tracking, "cancelled", "2026-12-01T10:00:00Z");
    // A confused courier later reports the parcel delivered.
    await courier(s.tenantId, s.tracking, "delivered", "2026-12-02T10:00:00Z");
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("cancelled");
    const { whatsappStatusQueue } = await import("@/server/whatsapp/schema");
    const msgs = await withTenant(s.tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(msgs.map((m) => m.body).join("\n")).not.toContain("delivered");
  });
});

describe("cancelling locally when the courier account is gone (review item 1)", () => {
  beforeEach(() => useCourierKey());

  it("refuses a local-only cancel while the courier is connected, and without the merchant's confirmation", async () => {
    const s = await shippedOrder("cxl-local-refuse");
    await expect(cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId), {}, { localOnly: true, confirmedAtCourier: true }))
      .rejects.toMatchObject({ reason: "courier_connected" });
    await disconnectCourier(s.tenantId, "fake", audit(s.ownerId));
    await expect(cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId), {}, { localOnly: true, confirmedAtCourier: false }))
      .rejects.toMatchObject({ reason: "confirm_courier_cancel" });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("awaiting_pickup");
  });

  it("with the account disconnected and the merchant's confirmation, closes the shipment and cancels the order, restocking once, audited", async () => {
    const s = await shippedOrder("cxl-local", { quantity: 1, stock: 3 });
    await disconnectCourier(s.tenantId, "fake", audit(s.ownerId));
    // The ordinary cancel cannot reach the courier.
    await expect(cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId))).rejects.toMatchObject({ code: "courier_not_connected" });

    await cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId), {}, { localOnly: true, confirmedAtCourier: true });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("cancelled");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(3);
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship.state).toBe("cancelled");
    expect(FakeCourier.cancelled.size).toBe(0);
    const [evt] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "shipment.cancelled")));
    expect(evt.metadata).toMatchObject({ by: "staff", localOnly: true, confirmedAtCourier: true });
  });
});
