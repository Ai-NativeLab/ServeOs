import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { db } from "@/db/client";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder } from "@/server/ordering/service";
import { orderStatusEvents } from "@/server/ordering/schema";
import { customers } from "@/server/customers/schema";
import { createDeliveryArea } from "@/server/branches/service";
import * as ordersRoute from "@/app/api/public/v1/orders/route";
import * as orderRoute from "@/app/api/public/v1/orders/[id]/route";
import * as statusRoute from "@/app/api/public/v1/orders/[id]/status/route";
import * as customersRoute from "@/app/api/public/v1/customers/route";
import * as customerRoute from "@/app/api/public/v1/customers/[id]/route";
import * as areasRoute from "@/app/api/public/v1/delivery-areas/route";
import { callRoute, seedStoreWithKey } from "../test-helpers";
import { flushApiPiiReads } from "../pii-reads";

async function order(s: { tenantId: string; branchId: string; productId: string }, name = "Mona") {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: name, customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

/** Reads are recorded off the request path; the worker's flush folds them into the chain. */
async function piiEvents(tenantId: string) {
  await flushApiPiiReads();
  return withTenant(tenantId, (tx) => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, "customer.pii_viewed"), eq(auditEvents.actorType, "api_key"))));
}

describe("GET /orders", () => {
  it("lists with filters and cursor, tenant-scoped, and records one PII read per request", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    const other = await seedStoreWithKey(["orders:read"]);
    await order(other, "Other tenant");
    const o1 = await order(s, "A");
    const o2 = await order(s, "B");
    const o3 = await order(s, "C");

    const p1 = await (await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders?limit=2" })).json();
    expect(p1.data.map((o: { id: string }) => o.id)).toEqual([o3.orderId, o2.orderId]);
    expect(p1.data[0]).not.toHaveProperty("status_token");
    expect(p1.data[0].customer).toMatchObject({ name: "C", phone: expect.any(String) });
    const p2 = await (await callRoute(ordersRoute.GET, { key: s.rawKey, path: `/orders?limit=2&cursor=${p1.next_cursor}` })).json();
    expect(p2.data.map((o: { id: string }) => o.id)).toEqual([o1.orderId]);
    expect(p2.next_cursor).toBeNull();

    const filtered = await (await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders?status=completed" })).json();
    expect(filtered.data).toEqual([]);
    const bad = await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders?status=lost" });
    expect(bad.status).toBe(400);

    const events = await piiEvents(s.tenantId);
    expect(events).toHaveLength(2); // the empty filtered page records nothing
    expect(events[0].metadata).toMatchObject({ apiKeyId: s.keyId, entityIds: [o3.orderId, o2.orderId] });
    expect(JSON.stringify(events)).not.toContain("01012345678");
  });

  it("requires orders:read", async () => {
    const s = await seedStoreWithKey(["products:read"]);
    const res = await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders" });
    expect(res.status).toBe(403);
  });
});

describe("GET /orders/{id}", () => {
  it("returns items and status history; another tenant's order is 404", async () => {
    const a = await seedStoreWithKey(["orders:read"]);
    const b = await seedStoreWithKey(["orders:read"]);
    const oa = await order(a);
    const ob = await order(b);
    const res = await callRoute(orderRoute.GET, { key: a.rawKey, path: `/orders/${oa.orderId}`, params: { id: oa.orderId } });
    const { data } = await res.json();
    expect(data.items).toHaveLength(1);
    expect(data.items[0]).toMatchObject({ product_id: a.productId, quantity: 1 });
    expect(Array.isArray(data.status_history)).toBe(true);
    const foreign = await callRoute(orderRoute.GET, { key: a.rawKey, path: `/orders/${ob.orderId}`, params: { id: ob.orderId } });
    expect(foreign.status).toBe(404);
  });
});

describe("POST /orders/{id}/status", () => {
  it("changes status through the state machine with the key as actor", async () => {
    const s = await seedStoreWithKey(["orders:write"]);
    const o = await order(s);
    const res = await callRoute(statusRoute.POST, {
      key: s.rawKey, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId }, body: { status: "confirmed" },
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data.status).toBe("confirmed");

    const [ev] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "order.status_changed"), eq(auditEvents.entityId, o.orderId))));
    expect(ev).toMatchObject({ actorType: "api_key", actorUserId: null });
    expect(ev.metadata).toMatchObject({ before: "pending", after: "confirmed", apiKeyId: s.keyId });
    const history = await withTenant(s.tenantId, (tx) => tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, o.orderId)));
    expect(history.find((h) => h.toStatus === "confirmed")?.changedByUserId).toBeNull();
  });

  it("409 invalid_transition for a move the state machine refuses; 422 for an unknown status", async () => {
    const s = await seedStoreWithKey(["orders:write"]);
    const o = await order(s);
    const skip = await callRoute(statusRoute.POST, {
      key: s.rawKey, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId }, body: { status: "completed" },
    });
    expect(skip.status).toBe(409);
    expect((await skip.json()).error.code).toBe("invalid_transition");
    const junk = await callRoute(statusRoute.POST, {
      key: s.rawKey, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId }, body: { status: "teleported" },
    });
    expect(junk.status).toBe(422);
  });

  it("orders:read alone cannot change status; another tenant's order is 404", async () => {
    const reader = await seedStoreWithKey(["orders:read"]);
    const o = await order(reader);
    const denied = await callRoute(statusRoute.POST, {
      key: reader.rawKey, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId }, body: { status: "confirmed" },
    });
    expect(denied.status).toBe(403);
    const writer = await seedStoreWithKey(["orders:write"]);
    const foreign = await callRoute(statusRoute.POST, {
      key: writer.rawKey, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId }, body: { status: "confirmed" },
    });
    expect(foreign.status).toBe(404);
  });
});

describe("customers", () => {
  it("lists and gets without password hashes, recording PII reads", async () => {
    const s = await seedStoreWithKey(["customers:read"]);
    const [c] = await withTenant(s.tenantId, (tx) => tx.insert(customers).values({
      tenantId: s.tenantId, name: "Sara", email: "sara@x.com", phone: "01099999999", passwordHash: "scrypt$secret",
    }).returning());
    const list = await callRoute(customersRoute.GET, { key: s.rawKey, path: "/customers" });
    const text = await list.text();
    expect(text).not.toContain("scrypt$secret");
    expect(JSON.parse(text).data).toHaveLength(1);
    const one = await callRoute(customerRoute.GET, { key: s.rawKey, path: `/customers/${c.id}`, params: { id: c.id } });
    expect((await one.json()).data).toMatchObject({ id: c.id, email: "sara@x.com" });
    expect(await piiEvents(s.tenantId)).toHaveLength(2);

    const other = await seedStoreWithKey(["customers:read"]);
    const foreign = await callRoute(customerRoute.GET, { key: other.rawKey, path: `/customers/${c.id}`, params: { id: c.id } });
    expect(foreign.status).toBe(404);
    expect(await db.select().from(customers)).toHaveLength(0); // RLS backstop: no tenant, no rows
  });
});

describe("GET /delivery-areas", () => {
  it("lists this tenant's areas, filterable by branch", async () => {
    const s = await seedStoreWithKey(["delivery_areas:read"]);
    await createDeliveryArea(s.tenantId, s.branchId, { nameEn: "Zamalek", nameAr: "الزمالك", deliveryFee: "25", minOrderAmount: "0" });
    const res = await callRoute(areasRoute.GET, { key: s.rawKey, path: `/delivery-areas?branch_id=${s.branchId}` });
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ name_en: "Zamalek", delivery_fee: "25", branch_id: s.branchId });
  });
});
