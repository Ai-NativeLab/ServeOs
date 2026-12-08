import { describe, it, expect } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { seedTrackingStore, webOrder } from "@/server/tracking/test-helpers";
import { funnelDaily, funnelEvents, funnelOrderDaily, funnelProductDaily, funnelRollupState, funnelSourceDaily } from "./schema";
import { visitorHash } from "./keys";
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
      await tx.insert(funnelEvents).values({ tenantId: a.id, event: "visit", visitorHash: "h" });
      await tx.insert(funnelDaily).values({ tenantId: a.id, day: "2026-12-01", visits: 3 });
      await tx.insert(funnelProductDaily).values({ tenantId: a.id, day: "2026-12-01", productId: product, views: 2 });
      await tx.insert(funnelSourceDaily).values({ tenantId: a.id, day: "2026-12-01", source: "facebook", visits: 1 });
      await tx.insert(funnelRollupState).values({ tenantId: a.id, rolledThrough: "2026-12-01" });
      await tx.insert(funnelOrderDaily).values({ tenantId: a.id, day: "2026-12-01", source: "facebook", ordersPlaced: 1 });
    });
    for (const table of [funnelEvents, funnelDaily, funnelProductDaily, funnelSourceDaily, funnelRollupState, funnelOrderDaily]) {
      expect(await withTenant(b.id, (tx) => tx.select().from(table))).toHaveLength(0);
      expect(await withTenant(a.id, (tx) => tx.select().from(table))).toHaveLength(1);
      expect(await db.select().from(table)).toHaveLength(0);
    }
    await expect(withTenant(b.id, (tx) => tx.insert(funnelEvents).values({ tenantId: a.id, event: "visit" }))).rejects.toThrow();
  });

  it("have no column that could hold a name, phone, email, address, IP or browser — and no raw visitor id", async () => {
    const { rows } = await db.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns WHERE table_name = 'funnel_events' ORDER BY column_name`);
    expect(rows.map((r) => r.column_name)).toEqual(
      ["campaign", "event", "id", "occurred_at", "order_id", "product_id", "session_id", "source", "tenant_id", "visitor_hash"],
    );
  });
});

describe("beacon body", () => {
  it("accepts a known event with only the fields that event carries", () => {
    // Labels are normalised (lower case, trimmed, a limited character set).
    expect(parseBeaconBody(JSON.stringify({ e: "visit", s: "Facebook", c: "  Ramadan\u0000 sale ", p: VID, name: "Ahmed", k: "t.k" })))
      .toEqual({ event: "visit", productId: null, source: "facebook", campaign: "ramadan_sale", token: "t.k" });
    expect(parseBeaconBody(JSON.stringify({ e: "visit" }))).toEqual({ event: "visit", productId: null, source: "direct", campaign: null, token: null });
    expect(parseBeaconBody(JSON.stringify({ e: "product_view", p: VID, s: "x", c: "y" })))
      .toEqual({ event: "product_view", productId: VID, source: null, campaign: null, token: null });
  });

  it("drops a source or campaign that looks like an email address or a phone number", () => {
    expect(parseBeaconBody(JSON.stringify({ e: "visit", s: "ahmed@example.com", c: "call 01012345678" })))
      .toMatchObject({ source: "direct", campaign: null });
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
  it("records one visit per session, product events for the store's own products, and stores only a per-day visitor hash", async () => {
    const { tenant, pizza } = await seedTrackingStore("fn-rec");
    const ctx = { visitorId: VID, sessionId: SID };
    expect(await recordBeaconEvent(tenant.id, ctx, { event: "visit", productId: null, source: "facebook", campaign: "eid" })).toBe("recorded");
    // A second visit in the same session is dropped by the database (one per session).
    expect(await recordBeaconEvent(tenant.id, ctx, { event: "visit", productId: null, source: "facebook", campaign: "eid" })).toBe("duplicate_visit");
    expect(await recordBeaconEvent(tenant.id, ctx, { event: "product_view", productId: pizza.id, source: null, campaign: null })).toBe("recorded");
    expect(await recordBeaconEvent(tenant.id, ctx, { event: "add_to_cart", productId: VID, source: null, campaign: null })).toBe("unknown_product");
    const rows = await events(tenant.id);
    const hash = await visitorHash(VID, new Date());
    expect(rows.map((r) => [r.event, r.visitorHash, r.sessionId, r.productId, r.source, r.campaign])).toEqual([
      ["visit", hash, SID, null, "facebook", "eid"],
      ["product_view", hash, SID, pizza.id, null, null],
    ]);
    expect(JSON.stringify(rows)).not.toContain(VID);
  });

  it("keeps one visit per session even when two arrive at once", async () => {
    const { tenant } = await seedTrackingStore("fn-race");
    const visit = { event: "visit" as const, productId: null, source: "direct", campaign: null };
    const outcomes = await Promise.all([1, 2, 3].map(() => recordBeaconEvent(tenant.id, { visitorId: VID, sessionId: SID }, visit)));
    expect(outcomes.filter((o) => o === "recorded")).toHaveLength(1);
    expect(await events(tenant.id)).toHaveLength(1);
  });

  it("stops a visitor after the per-minute limit, atomically", async () => {
    const { tenant, pizza } = await seedTrackingStore("fn-limit");
    const now = new Date("2026-12-08T10:00:05Z");
    const view = { event: "product_view" as const, productId: pizza.id, source: null, campaign: null };
    const outcomes = await Promise.all(Array.from({ length: VISITOR_EVENTS_PER_MINUTE + 5 }, () =>
      recordBeaconEvent(tenant.id, { visitorId: VID, sessionId: SID, now }, view)));
    expect(outcomes.filter((o) => o === "recorded")).toHaveLength(VISITOR_EVENTS_PER_MINUTE);
    expect(outcomes.filter((o) => o === "rate_limited")).toHaveLength(5);
    const later = new Date(now.getTime() + 61_000);
    expect(await recordBeaconEvent(tenant.id, { visitorId: VID, sessionId: SID, now: later }, view)).toBe("recorded");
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
    const hash = await visitorHash(VID, new Date());
    expect(rows.map((r) => [r.event, r.orderId, r.visitorHash, r.sessionId])).toEqual([["order_placed", res.orderId, hash, SID]]);

    const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenant.id, res.orderId, to, owner.id);
    rows = await events(tenant.id);
    expect(rows.filter((r) => r.event === "order_completed").map((r) => [r.orderId, r.visitorHash])).toEqual([[res.orderId, hash]]);

    // A malformed cookie value never fails the order; it is just not linked.
    const odd = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id), attribution: { data: null, adConsent: false, visitorId: "not-a-uuid", funnelSessionId: "x" },
    });
    rows = await events(tenant.id);
    expect(rows.find((r) => r.orderId === odd.orderId)).toMatchObject({ event: "order_placed", visitorHash: null, sessionId: null });

    // A POS order leaves no funnel trace.
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), channel: "pos" });
    expect(await events(tenant.id)).toHaveLength(3);
  });

  it("records nothing for a shopper who declined: no order_placed, and so no order_completed", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("fn-declined");
    const res = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id),
      attribution: { data: null, adConsent: false, visitorId: VID, funnelSessionId: SID, funnelDeclined: true },
    });
    const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenant.id, res.orderId, to, owner.id);
    expect(await events(tenant.id)).toHaveLength(0);
  });
});
