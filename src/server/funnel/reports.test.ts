import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { users } from "@/server/auth/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { sanitizeAttribution } from "@/lib/tracking/attribution";
import { seedTrackingStore, webOrder } from "@/server/tracking/test-helpers";
import { recordBeaconEvent } from "./record";
import { rollUpAndPurgeFunnel } from "./retention";
import { getFunnelReport, parseFunnelRange, localToday, SOURCE_PAGE_SIZE } from "./reports";
import { withTenant } from "@/db/with-tenant";
import { funnelRollupState, funnelSourceDaily } from "./schema";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("funnel range", () => {
  it("defaults to the last 30 local days and never runs past today or beyond a year", () => {
    expect(parseFunnelRange({}, "2026-12-08")).toEqual({ from: "2026-11-09", to: "2026-12-08" });
    expect(parseFunnelRange({ from: "2026-12-05", to: "2026-12-01" }, "2026-12-08")).toEqual({ from: "2026-12-01", to: "2026-12-05" });
    expect(parseFunnelRange({ from: "2026-12-01", to: "2027-01-01" }, "2026-12-08")).toEqual({ from: "2026-12-01", to: "2026-12-08" });
    expect(parseFunnelRange({ from: "2020-01-01", to: "2026-12-08" }, "2026-12-08").from).toBe("2025-12-08");
    expect(parseFunnelRange({ from: "2026-02-31", to: "x" }, "2026-12-08")).toEqual({ from: "2026-11-09", to: "2026-12-08" });
    expect(localToday("Asia/Riyadh", new Date("2026-12-07T22:30:00Z"))).toBe("2026-12-08");
  });
});

/**
 * Done when (#241): a merchant can see where shoppers drop off and which
 * campaign brings completed orders.
 */
describe("G14 done-when: the funnel report", () => {
  it("shows each step's sessions, conversion, delivered share, net revenue and the campaign that brought completed orders", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("fn-report");
    const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
    const beacon = (n: number, event: "visit" | "product_view" | "add_to_cart" | "checkout_start", source: string | null = null, campaign: string | null = null) =>
      recordBeaconEvent(tenant.id, { visitorId: uuid(n), sessionId: uuid(100 + n) }, {
        event, productId: event === "visit" ? null : pizza.id, source: event === "visit" ? (source ?? "direct") : null, campaign,
      });
    // Ten sessions visit (six from the Eid campaign); six view; four add; three start checkout; two order.
    for (let n = 1; n <= 10; n++) await beacon(n, "visit", n <= 6 ? "facebook" : null, n <= 6 ? "eid" : null);
    for (let n = 1; n <= 6; n++) await beacon(n, "product_view");
    for (let n = 1; n <= 4; n++) await beacon(n, "add_to_cart");
    for (let n = 1; n <= 3; n++) await beacon(n, "checkout_start");

    const order = async (n: number, campaign: string) => placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id),
      attribution: { data: sanitizeAttribution({ utmSource: "facebook", utmCampaign: campaign }), adConsent: false, visitorId: uuid(n), funnelSessionId: uuid(100 + n) },
    });
    const eid = await order(1, "eid");
    await order(2, "eid"); // placed, never completed
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenant.id, eid.orderId, to, owner.id);

    const today = localToday(tenant.timezone);
    const report = await getFunnelReport(tenant.id, { from: today, to: today });

    // Where shoppers drop off: sessions at each step.
    expect(report.totals).toMatchObject({ visits: 10, viewSessions: 6, cartSessions: 4, checkoutSessions: 3, orderSessions: 2, ordersPlaced: 2, ordersCompleted: 1 });
    expect(report.conversionRate).toBeCloseTo(0.2);
    expect(report.orders).toMatchObject({ placed: 2, completed: 1, deliveredShare: 0.5 });
    // Two pizzas at 100, pickup, VAT added on top at checkout: net of VAT = 200.
    expect(report.orders.netRevenue).toBe(200);

    // Which campaign brings completed orders.
    const eidRow = report.sources.find((s) => s.source === "facebook" && s.campaign === "eid")!;
    expect(eidRow).toMatchObject({ visits: 6, ordersPlaced: 2, ordersCompleted: 1, deliveredShare: 0.5, netRevenue: 200 });
    // Four direct visits and no orders: under the threshold, so grouped as "other".
    expect(report.sources.find((s) => s.source === "other")).toMatchObject({ visits: 4, ordersPlaced: 0 });
    expect(report.sources[0].campaign).toBe("eid");

    const p = report.products.find((x) => x.productId === pizza.id)!;
    expect(p).toMatchObject({ name: "Margherita", views: 6, addToCarts: 4, orders: 2, units: 4 });
  });

  it("gives the same answer from rollups as from raw events", async () => {
    const { tenant, pizza } = await seedTrackingStore("fn-same");
    for (let n = 1; n <= 3; n++) {
      await recordBeaconEvent(tenant.id, { visitorId: uuid(n), sessionId: uuid(100 + n), now: new Date("2026-12-03T10:00:00Z") },
        { event: "visit", productId: null, source: "tiktok", campaign: "launch" });
      await recordBeaconEvent(tenant.id, { visitorId: uuid(n), sessionId: uuid(100 + n), now: new Date("2026-12-03T10:01:00Z") },
        { event: "product_view", productId: pizza.id, source: null, campaign: null });
    }
    const range = { from: "2026-12-01", to: "2026-12-05" };
    const live = await getFunnelReport(tenant.id, range);
    await rollUpAndPurgeFunnel(new Date("2026-12-06T12:00:00Z"));
    const rolled = await getFunnelReport(tenant.id, range);
    expect(rolled.days).toEqual(live.days);
    expect(rolled.totals).toEqual(live.totals);
    expect(rolled.products).toEqual(live.products);
    expect(rolled.sources).toEqual(live.sources);
    expect(rolled.totals.visits).toBe(3);
  });

  it("folds a flood of made-up sources with no orders into one \"other\" line, and paginates the rest", async () => {
    const { tenant } = await seedTrackingStore("fn-flood");
    const day = "2026-12-03";
    await withTenant(tenant.id, async (tx) => {
      // 200 junk labels with one visit each, and 30 real campaigns with ten.
      await tx.insert(funnelSourceDaily).values(Array.from({ length: 200 }, (_, i) => ({ tenantId: tenant.id, day, source: `junk${i}`, campaign: `x${i}`, visits: 1 })));
      await tx.insert(funnelSourceDaily).values(Array.from({ length: 30 }, (_, i) => ({ tenantId: tenant.id, day, source: "facebook", campaign: `c${String(i).padStart(2, "0")}`, visits: 10 })));
      await tx.insert(funnelRollupState).values({ tenantId: tenant.id, rolledThrough: "2026-12-05" });
    });
    const range = { from: "2026-12-01", to: "2026-12-05" };
    const first = await getFunnelReport(tenant.id, range);
    expect(first.sourcePage).toEqual({ page: 0, pageSize: SOURCE_PAGE_SIZE, total: 31 });
    expect(first.sources).toHaveLength(SOURCE_PAGE_SIZE);
    const second = await getFunnelReport(tenant.id, range, { sourcePage: 1 });
    expect(second.sources).toHaveLength(31 - SOURCE_PAGE_SIZE);
    const all = [...first.sources, ...second.sources];
    expect(all.filter((s) => s.source === "other")).toEqual([expect.objectContaining({ source: "other", campaign: "", visits: 200 })]);
    expect(all.some((s) => s.source.startsWith("junk"))).toBe(false);
  });
});
