import { describe, it, expect, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { auditLogs } from "@/server/platform/audit.schema";
import { funnelDaily, funnelEvents, funnelProductDaily, funnelRollupState, funnelSourceDaily } from "./schema";
import { rollUpAndPurgeFunnel, RAW_EVENT_RETENTION_DAYS } from "./retention";

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const P = "33333333-3333-4333-8333-333333333333";
// A session has one visit (a unique index): a later visit is a new session.
const S3 = "44444444-4444-4444-8444-444444444444";

async function store(slug: string, timezone = "Africa/Cairo") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active", timezone }).returning();
  return t.id;
}

describe("funnel rollup and retention", () => {
  it("rolls closed local days into the daily tables, leaves today live, and is idempotent", async () => {
    const id = await store("fr-roll");
    // Cairo is UTC+2 in December: 23:30 UTC on the 1st is the 2nd locally.
    const at = (iso: string) => new Date(iso);
    const ev = (event: "visit" | "product_view" | "add_to_cart" | "order_placed", iso: string, session: string, extra: object = {}) =>
      ({ tenantId: id, event, occurredAt: at(iso), sessionId: session, ...extra });
    await withTenant(id, (tx) => tx.insert(funnelEvents).values([
      ev("visit", "2026-12-01T10:00:00Z", S1, { source: "facebook", campaign: "eid" }),
      ev("product_view", "2026-12-01T10:01:00Z", S1, { productId: P }),
      ev("product_view", "2026-12-01T10:02:00Z", S1, { productId: P }),
      ev("add_to_cart", "2026-12-01T10:03:00Z", S1, { productId: P }),
      ev("visit", "2026-12-01T23:30:00Z", S2),
      ev("visit", "2026-12-05T09:00:00Z", S3),
    ]));
    const now = new Date("2026-12-05T12:00:00Z");
    await rollUpAndPurgeFunnel(now);
    await rollUpAndPurgeFunnel(now); // again: same totals

    const daily = await withTenant(id, (tx) => tx.select().from(funnelDaily));
    expect(daily.map((d) => [d.day, d.visits, d.viewSessions, d.cartSessions, d.productViews, d.addToCarts]).sort()).toEqual([
      ["2026-12-01", 1, 1, 1, 2, 1],
      ["2026-12-02", 1, 0, 0, 0, 0],
    ]);
    expect((await withTenant(id, (tx) => tx.select().from(funnelProductDaily))).map((p) => [p.day, p.productId, p.views, p.addToCarts]))
      .toEqual([["2026-12-01", P, 2, 1]]);
    expect((await withTenant(id, (tx) => tx.select().from(funnelSourceDaily))).map((s) => [s.day, s.source, s.campaign, s.visits]).sort())
      .toEqual([["2026-12-01", "facebook", "eid", 1], ["2026-12-02", "direct", "", 1]]);
    const [state] = await withTenant(id, (tx) => tx.select().from(funnelRollupState));
    expect(state.rolledThrough).toBe("2026-12-04");
    // Nothing was old enough to delete.
    expect(await withTenant(id, (tx) => tx.select().from(funnelEvents))).toHaveLength(6);
  });

  it(`deletes raw events older than ${RAW_EVENT_RETENTION_DAYS} days once their day is rolled up, with one audit summary`, async () => {
    const id = await store("fr-purge");
    const now = new Date("2026-12-05T12:00:00Z");
    const old = new Date(now.getTime() - (RAW_EVENT_RETENTION_DAYS + 2) * 86_400_000);
    await withTenant(id, (tx) => tx.insert(funnelEvents).values([
      { tenantId: id, event: "visit", occurredAt: old, sessionId: S1 },
      { tenantId: id, event: "visit", occurredAt: new Date("2026-12-04T10:00:00Z"), sessionId: S2 },
    ]));
    const result = await rollUpAndPurgeFunnel(now);
    expect(result.eventsDeleted).toBe(1);
    expect(await withTenant(id, (tx) => tx.select().from(funnelEvents))).toHaveLength(1);
    // The deleted day's total survives in the rollup.
    const daily = await withTenant(id, (tx) => tx.select().from(funnelDaily));
    expect(daily.reduce((s, d) => s + d.visits, 0)).toBe(2);
    const audits = await withTenant(id, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, id), eq(auditEvents.action, "funnel.data_purged"))));
    expect(audits).toHaveLength(1);
  });
  it("rolls every other store when one store's rollup fails, records the failure, and alerts the platform once a day when it repeats", async () => {
    const good = await store("fr-good");
    const bad = await store("fr-bad", "Mars/Olympus_Mons"); // an unknown zone: its queries fail
    await withTenant(good, (tx) => tx.insert(funnelEvents).values({ tenantId: good, event: "visit", occurredAt: new Date("2026-12-01T10:00:00Z"), sessionId: S1 }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = await rollUpAndPurgeFunnel(new Date("2026-12-05T12:00:00Z"));
      expect(first).toMatchObject({ storesFailed: 1 });
      expect((await withTenant(good, (tx) => tx.select().from(funnelDaily))).map((d) => d.visits)).toEqual([1]);
      const [state] = await withTenant(bad, (tx) => tx.select().from(funnelRollupState));
      expect(state).toMatchObject({ failures: 1 });
      expect(state.lastError).toBeTruthy();
      const alerts = () => db.select().from(auditLogs).where(eq(auditLogs.action, "alert.funnel_rollup_failed"));
      expect(await alerts()).toHaveLength(0); // one failure is not yet "repeated"

      await rollUpAndPurgeFunnel(new Date("2026-12-05T13:00:00Z"));
      await rollUpAndPurgeFunnel(new Date("2026-12-05T18:00:00Z"));
      expect(await alerts()).toHaveLength(1); // once a day
      await rollUpAndPurgeFunnel(new Date("2026-12-06T19:00:00Z"));
      expect(await alerts()).toHaveLength(2);
    } finally {
      log.mockRestore();
    }
  });

  it("recomputes a recent day when a late event arrives, and counts a session that crosses midnight on the day it started", async () => {
    const id = await store("fr-late", "UTC");
    await withTenant(id, (tx) => tx.insert(funnelEvents).values([
      { tenantId: id, event: "visit", occurredAt: new Date("2026-12-03T23:50:00Z"), sessionId: S1 },
      { tenantId: id, event: "product_view", occurredAt: new Date("2026-12-04T00:10:00Z"), sessionId: S1, productId: P },
    ]));
    await rollUpAndPurgeFunnel(new Date("2026-12-05T00:05:00Z"));
    // A beacon for the 4th that committed just after the run.
    await withTenant(id, (tx) => tx.insert(funnelEvents).values({ tenantId: id, event: "visit", occurredAt: new Date("2026-12-04T23:59:59Z"), sessionId: S2 }));
    await rollUpAndPurgeFunnel(new Date("2026-12-05T06:00:00Z"));
    const daily = await withTenant(id, (tx) => tx.select().from(funnelDaily));
    const byDay = Object.fromEntries(daily.map((d) => [d.day, [d.visits, d.viewSessions, d.productViews]]));
    // S1 started on the 3rd: its view after midnight counts for the 3rd's
    // funnel; the view EVENT itself is the 4th's.
    expect(byDay).toEqual({ "2026-12-03": [1, 1, 0], "2026-12-04": [1, 0, 1] });
  });
});
