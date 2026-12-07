import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { connectCourier, getCourierAccount, disconnectCourier } from "./accounts";
import { shipments, shipmentEvents } from "./schema";
import { onlineStore, useCourierKey } from "./test-helpers";

const address = { governorate: "Giza", city: "Dokki", street: "12 Tahrir St" };

async function storeWithOrder(slug: string) {
  const s = await onlineStore(slug);
  const res = await placeOrder(s.tenantId, {
    branchId: s.branch.id, fulfillmentType: "shipping", customerName: "Ahmed", customerPhone: "01012345678",
    shippingZoneId: s.zone.id, shippingAddress: address, lines: [{ productId: s.shirt.id, quantity: 1, selectedOptionIds: [] }],
  });
  await connectCourier(s.tenantId, { courier: "fake", fields: { apiKey: "fake-key-1234" } });
  const account = await getCourierAccount(s.tenantId, "fake");
  return { ...s, orderId: res.orderId, account };
}

const shipmentRow = (tenantId: string, orderId: string, accountId: string | null, tracking: string) => ({
  tenantId, orderId, courierAccountId: accountId, courier: "fake" as const, courierShipmentId: `c-${tracking}`,
  trackingNumber: tracking, codAmount: "450.00",
});

describe("shipments and shipment_events tables", () => {
  beforeEach(() => useCourierKey());

  it("allow one active shipment per order, any number of cancelled ones", async () => {
    const { tenantId, orderId, account } = await storeWithOrder("shp-one-active");
    await withTenant(tenantId, (tx) => tx.insert(shipments).values({ ...shipmentRow(tenantId, orderId, account.id, "T1"), state: "cancelled" }));
    await withTenant(tenantId, (tx) => tx.insert(shipments).values(shipmentRow(tenantId, orderId, account.id, "T2")));
    await expect(withTenant(tenantId, (tx) => tx.insert(shipments).values(shipmentRow(tenantId, orderId, account.id, "T3")))).rejects.toThrow();
  });

  it("deduplicate events per tenant, courier and dedupe key", async () => {
    const { tenantId } = await storeWithOrder("shp-dedupe");
    const ev = { tenantId, courier: "fake" as const, source: "webhook" as const, dedupeKey: "k1", trackingNumber: "T", courierStatus: "delivered", raw: {}, occurredAt: new Date() };
    await withTenant(tenantId, (tx) => tx.insert(shipmentEvents).values(ev));
    await expect(withTenant(tenantId, (tx) => tx.insert(shipmentEvents).values(ev))).rejects.toThrow();
    const inserted = await withTenant(tenantId, (tx) => tx.insert(shipmentEvents).values(ev).onConflictDoNothing().returning());
    expect(inserted).toEqual([]);
  });

  it("keep a shipment's history when the courier is disconnected", async () => {
    const { tenantId, orderId, account } = await storeWithOrder("shp-disconnect");
    await withTenant(tenantId, (tx) => tx.insert(shipments).values(shipmentRow(tenantId, orderId, account.id, "T1")));
    await disconnectCourier(tenantId, "fake");
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(shipments).where(eq(shipments.orderId, orderId)));
    expect(row).toMatchObject({ trackingNumber: "T1", courierAccountId: null });
  });

  it("RLS: isolated per tenant, invisible without tenant context, and cross-tenant writes refused", async () => {
    const a = await storeWithOrder("shp-rls-a");
    const b = await storeWithOrder("shp-rls-b");
    await withTenant(a.tenantId, (tx) => tx.insert(shipments).values(shipmentRow(a.tenantId, a.orderId, a.account.id, "TA")));
    await withTenant(a.tenantId, (tx) => tx.insert(shipmentEvents).values({
      tenantId: a.tenantId, courier: "fake", source: "webhook", dedupeKey: "a1", trackingNumber: "TA", courierStatus: "x", raw: {}, occurredAt: new Date(),
    }));
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(shipments))).toHaveLength(0);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(shipmentEvents))).toHaveLength(0);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(shipments))).toHaveLength(1);
    expect(await db.select().from(shipments)).toHaveLength(0);
    expect(await db.select().from(shipmentEvents)).toHaveLength(0);
    await expect(withTenant(b.tenantId, (tx) => tx.insert(shipments).values(shipmentRow(a.tenantId, a.orderId, null, "TX")))).rejects.toThrow();
    await expect(withTenant(b.tenantId, (tx) => tx.insert(shipmentEvents).values({
      tenantId: a.tenantId, courier: "fake", source: "webhook", dedupeKey: "b1", trackingNumber: "TA", courierStatus: "x", raw: {}, occurredAt: new Date(),
    }))).rejects.toThrow();
  });
});
