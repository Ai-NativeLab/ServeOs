import { describe, it, expect } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { seedTrackingStore, webOrder } from "@/server/tracking/test-helpers";
import { funnelDaily, funnelEvents, funnelProductDaily, funnelRollupState, funnelSourceDaily } from "./schema";
import { parseBeaconBody, recordBeaconEvent, VISITOR_EVENTS_PER_MINUTE } from "./record";

const VID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";

async function events(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(funnelEvents).where(eq(funnelEvents.tenantId, tenantId)));
}

describe("funnel tables", () => {
  it("keep every row inside its tenant (FORCE RLS)", async () => {
    const [a] = await db.insert(tenants).values({ slug: "fn-a", name: "A", country: "EG", status: "active" }).returning();
    const [b] = await db.insert(tenants).values({ slug: "fn-b", name: "B", country: "EG", status: "active" }).returning();
    const product = "33333333-3333-4333-8333-333333333333";
    await withTenant(a.id, async (tx) => {
      await tx.insert(funnelEvents).values({ tenantId: a.id, event: "visit", visitorId: VID });
      await tx.insert(funnelDaily).values({ tenantId: a.id, day: "2026-12-01", visits: 3 });
      await tx.insert(funnelProductDaily).values({ tenantId: a.id, day: "2026-12-01", productId: product, views: 2 });
      await tx.insert(funnelSourceDaily).values({ tenantId: a.id, day: "2026-12-01", source: "facebook", visits: 1 });
      await tx.insert(funnelRollupState).values({ tenantId: a.id, rolledThrough: "2026-12-01" });
    });
    for (const table of [funnelEvents, funnelDaily, funnelProductDaily, funnelSourceDaily, funnelRollupState]) {
      expect(await withTenant(b.id, (tx) => tx.select().from(table))).toHaveLength(0);
      expect(await withTenant(a.id, (tx) => tx.select().from(table))).toHaveLength(1);
      expect(await db.select().from(table)).toHaveLength(0);
    }
    await expect(withTenant(b.id, (tx) => tx.insert(funnelEvents).values({ tenantId: a.id, event: "visit" }))).rejects.toThrow();
  });

  it("have no column that could hold a name, phone, email, address, IP or browser", async () => {
    const { rows } = await db.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'funnel_events' ORDER BY column_name`);
    expect(rows.map((r) => r.column_name)).toEqual(
      ["campaign", "event", "id", "occurred_at", "order_id", "product_id", "session_id", "source", "tenant_id", "visitor_id"],
    );
  });
});

describe("beacon body", () => {
  it("accepts a known event with only the fields that event carries", () => {
    expect(parseBeaconBody(JSON.stringify({ e: "visit", s: "Facebook", c: "  Ramadan\u0000 sale ", p: VID, name: "Ahmed" })))
      .toEqual({ event: "visit", productId: null, source: "facebook", campaign: "Ramadan sale" });
    expect(parseBeaconBody(JSON.stringify({ e: "visit" }))).toEqual({ event: "visit", productId: null, source: "direct", campaign: null });
    expect(parseBeaconBody(JSON.stringify({ e: "product_view", p: VID, s: "x", c: "y" })))
      .toEqual({ event: "product_view", productId: VID, source: null, campaign: null });
  });

  it("refuses unknown events, product events without a product id, order events and junk", () => {
    expect(parseBeaconBody(JSON.stringify({ e: "order_placed" }))).toBeNull();
    expect(parseBeaconBody(JSON.stringify({ e: "add_to_cart" }))).toBeNull();
    expect(parseBeaconBody(JSON.stringify({ e: "add_to_cart", p: "not-a-uuid" }))).toBeNull();
    expect(parseBeaconBody("not json")).toBeNull();
    expect(parseBeaconBody("[]")).toBeNull();
  });
});

describe("recording beacon events", () => {
  it("records one visit per session, product events for the store's own products, and nothing else", async () => {
    const { tenant, pizza } = await seedTrackingStore("fn-rec");
    const ctx = { visitorId: VID, sessionId: SID };
    expect(await recordBeaconEvent(tenant.id, { ...ctx, newSession: true }, { event: "visit", productId: null, source: "facebook", campaign: "eid" })).toBe("recorded");
    expect(await recordBeaconEvent(tenant.id, { ...ctx, newSession: false }, { event: "visit", productId: null, source: "facebook", campaign: "eid" })).toBe("duplicate_visit");
    expect(await recordBeaconEvent(tenant.id, { ...ctx, newSession: false }, { event: "product_view", productId: pizza.id, source: null, campaign: null })).toBe("recorded");
    expect(await recordBeaconEvent(tenant.id, { ...ctx, newSession: false }, { event: "add_to_cart", productId: VID, source: null, campaign: null })).toBe("unknown_product");
    const rows = await events(tenant.id);
    expect(rows.map((r) => [r.event, r.visitorId, r.sessionId, r.productId, r.source, r.campaign])).toEqual([
      ["visit", VID, SID, null, "facebook", "eid"],
      ["product_view", VID, SID, pizza.id, null, null],
    ]);
  });

  it("stops a visitor after the per-minute limit", async () => {
    const { tenant, pizza } = await seedTrackingStore("fn-limit");
    const now = new Date();
    await withTenant(tenant.id, (tx) => tx.insert(funnelEvents).values(
      Array.from({ length: VISITOR_EVENTS_PER_MINUTE }, () => ({ tenantId: tenant.id, event: "product_view" as const, visitorId: VID, productId: pizza.id, occurredAt: now })),
    ));
    expect(await recordBeaconEvent(tenant.id, { visitorId: VID, sessionId: SID, newSession: false, now }, { event: "product_view", productId: pizza.id, source: null, campaign: null })).toBe("rate_limited");
    const later = new Date(now.getTime() + 61_000);
    expect(await recordBeaconEvent(tenant.id, { visitorId: VID, sessionId: SID, newSession: false, now: later }, { event: "product_view", productId: pizza.id, source: null, campaign: null })).toBe("recorded");
  });
});

describe("order events", () => {
  it("records order_placed with the visitor and session, and order_completed on completion — web orders only", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("fn-orders");
    const res = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id),
      attribution: { data: { utmSource: "facebook", utmCampaign: "eid" } as never, adConsent: false, visitorId: VID, funnelSessionId: SID },
    });
    let rows = await events(tenant.id);
    expect(rows.map((r) => [r.event, r.orderId, r.visitorId, r.sessionId])).toEqual([["order_placed", res.orderId, VID, SID]]);

    const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenant.id, res.orderId, to, owner.id);
    rows = await events(tenant.id);
    expect(rows.filter((r) => r.event === "order_completed").map((r) => [r.orderId, r.visitorId])).toEqual([[res.orderId, VID]]);

    // A malformed cookie value never fails the order; it is just not linked.
    const odd = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id), attribution: { data: null, adConsent: false, visitorId: "not-a-uuid", funnelSessionId: "x" },
    });
    rows = await events(tenant.id);
    expect(rows.find((r) => r.orderId === odd.orderId)).toMatchObject({ event: "order_placed", visitorId: null, sessionId: null });

    // A POS order leaves no funnel trace.
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), channel: "pos" });
    expect(await events(tenant.id)).toHaveLength(3);
  });
});
