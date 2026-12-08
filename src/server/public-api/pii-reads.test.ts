import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { pool } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder } from "@/server/ordering/service";
import * as ordersRoute from "@/app/api/public/v1/orders/route";
import * as statusRoute from "@/app/api/public/v1/orders/[id]/status/route";
import { createApiKey } from "./keys";
import { flushApiPiiReads } from "./pii-reads";
import { callRoute, seedStoreWithKey } from "./test-helpers";

/**
 * Personal-data reads made with a key are audited without touching the audit
 * chain's per-tenant lock on the request path (the lock placeOrder holds while
 * it numbers an order): the request records a pending read, the worker folds
 * pending reads into the chain, one customer.pii_viewed per request (#262 review).
 */
async function order(s: { tenantId: string; branchId: string; productId: string }) {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

async function piiEvents(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, "customer.pii_viewed"), eq(auditEvents.actorType, "api_key"))));
}

describe("API personal-data reads", () => {
  it("a list read does not wait for the tenant's audit-chain lock", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    await order(s);
    const holder = await pool.connect();
    try {
      // Whatever holds the chain lock (an order being placed, say) …
      await holder.query("SELECT pg_advisory_lock(hashtext($1)::bigint)", [s.tenantId]);
      // … an integrator's read is not queued behind it.
      const res = await Promise.race([
        callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders" }),
        new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 5_000)),
      ]);
      expect(res).not.toBe("blocked");
      expect((res as Response).status).toBe(200);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
    }
  });

  it("records one customer.pii_viewed per request once flushed: ids and field names, never values", async () => {
    const s = await seedStoreWithKey(["orders:read"]);
    const a = await order(s);
    const b = await order(s);
    await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders" });
    await callRoute(ordersRoute.GET, { key: s.rawKey, path: "/orders?status=completed" }); // empty page: nothing to record
    expect(await piiEvents(s.tenantId)).toHaveLength(0); // not on the request path
    await flushApiPiiReads();
    const events = await piiEvents(s.tenantId);
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({
      apiKeyId: s.keyId, via: "public_api", entityIds: [b.orderId, a.orderId], fields: expect.arrayContaining(["customerPhone"]), replayed: false,
    });
    expect(JSON.stringify(events)).not.toContain("01012345678");
    await flushApiPiiReads();
    expect(await piiEvents(s.tenantId)).toHaveLength(1); // folded once
  });

  it("an idempotent replay records the same personal-data view as the original response", async () => {
    const s = await seedStoreWithKey(["orders:write"]);
    const { secret } = await createApiKey(s.tenantId, { name: "w", scopes: ["orders:write"] }, s.ownerAudit);
    const o = await order(s);
    const call = () => callRoute(statusRoute.POST, {
      key: secret, method: "POST", path: `/orders/${o.orderId}/status`, params: { id: o.orderId },
      body: { status: "confirmed" }, headers: { "idempotency-key": "confirm-1" },
    });
    expect((await call()).status).toBe(200);
    const replay = await call();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    await flushApiPiiReads();
    const events = await piiEvents(s.tenantId);
    expect(events).toHaveLength(2);
    const [first, second] = events.sort((x, y) => x.seq - y.seq);
    expect(second.metadata).toMatchObject({ replayed: true, entityIds: [o.orderId] });
    expect((second.metadata as { fields: string[] }).fields).toEqual((first.metadata as { fields: string[] }).fields);
  });
});
