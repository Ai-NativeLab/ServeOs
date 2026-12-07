import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { missedOrders, missedOrderRestoreLinks, platformRateEvents } from "./schema";

async function tenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  return t;
}
const row = (tenantId: string, over: Partial<typeof missedOrders.$inferInsert> = {}) => ({
  tenantId, phone: "+201012345678", phoneKey: "1012345678", reason: "abandoned" as const, captureDay: "2026-12-08", sessionId: "s-1", ...over,
});

describe("missed_orders", () => {
  it("is invisible outside its tenant, fails closed without one, and refuses a row for another tenant (FORCE RLS)", async () => {
    const a = await tenant("mo-a");
    const b = await tenant("mo-b");
    await withTenant(a.id, (tx) => tx.insert(missedOrders).values(row(a.id)));
    expect(await withTenant(a.id, (tx) => tx.select().from(missedOrders))).toHaveLength(1);
    expect(await withTenant(b.id, (tx) => tx.select().from(missedOrders))).toHaveLength(0);
    expect(await db.select().from(missedOrders)).toHaveLength(0);
    await expect(withTenant(b.id, (tx) => tx.insert(missedOrders).values(row(a.id)))).rejects.toThrow();
  });

  it("holds one open record per phone, day and checkout session, but any number of closed ones", async () => {
    const t = await tenant("mo-one");
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id)));
    await expect(withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id)))).rejects.toThrow();
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { status: "dismissed" })));
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { captureDay: "2026-12-09" })));
    // Another checkout session with the same phone keeps its own record (review fix).
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { sessionId: "s-2" })));
    expect(await withTenant(t.id, (tx) => tx.select().from(missedOrders))).toHaveLength(4);
  });

  it("can drop the shopper's phone and name once converted (only the order link and status stay)", async () => {
    const t = await tenant("mo-scrub");
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { status: "converted", phone: null, phoneKey: null, customerName: null })));
    expect(await withTenant(t.id, (tx) => tx.select().from(missedOrders))).toHaveLength(1);
  });
});

describe("missed_order_restore_links", () => {
  it("is tenant-isolated (FORCE RLS) and holds several links per record", async () => {
    const a = await tenant("mo-link-a");
    const b = await tenant("mo-link-b");
    const [m] = await withTenant(a.id, (tx) => tx.insert(missedOrders).values(row(a.id)).returning());
    const link = (hash: string) => ({ tenantId: a.id, missedOrderId: m.id, tokenHash: hash, expiresAt: new Date(Date.now() + 1000) });
    await withTenant(a.id, (tx) => tx.insert(missedOrderRestoreLinks).values([link("h1"), link("h2")]));
    expect(await withTenant(a.id, (tx) => tx.select().from(missedOrderRestoreLinks))).toHaveLength(2);
    expect(await withTenant(b.id, (tx) => tx.select().from(missedOrderRestoreLinks))).toHaveLength(0);
    expect(await db.select().from(missedOrderRestoreLinks)).toHaveLength(0);
  });
});

describe("platform_rate_events", () => {
  it("is platform-wide: readable without a tenant, holding only hashes", async () => {
    await db.insert(platformRateEvents).values({ kind: "missed_capture_ip", keyHash: "abc" });
    expect(await db.select().from(platformRateEvents)).toHaveLength(1);
  });
});
