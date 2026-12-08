import { describe, it, expect } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { orders } from "@/server/ordering/schema";
import { refunds } from "@/server/pos/refund-schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { sanitizeAttribution } from "@/lib/tracking/attribution";
import { seedTrackingStore, webOrder } from "@/server/tracking/test-helpers";
import { rollUpAndPurgeFunnel } from "./retention";
import { getFunnelReport, localToday } from "./reports";
import { funnelOrderDaily } from "./schema";

/**
 * Net revenue (spec A9): the goods value after discounts, excluding VAT and
 * delivery, minus the goods share of refunds — never below zero.
 */
async function completedOrder(slug: string, figures: { subtotal: string; vat: string; delivery: string; total: string; service?: string }) {
  const { tenant, branch, pizza } = await seedTrackingStore(slug);
  const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
  const res = await placeOrder(tenant.id, {
    ...webOrder(branch.id, pizza.id),
    attribution: { data: sanitizeAttribution({ utmSource: "facebook", utmCampaign: "eid" }), adConsent: false },
  });
  for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(tenant.id, res.orderId, to, owner.id);
  // Pin the stored figures the formula reads (a delivery order with VAT on top).
  await withTenant(tenant.id, (tx) => tx.update(orders).set({
    subtotal: figures.subtotal, vatAmount: figures.vat, deliveryFee: figures.delivery, total: figures.total,
    serviceChargeAmount: figures.service ?? null,
  }).where(sql`id = ${res.orderId}`));
  return { tenant, branch, owner, orderId: res.orderId };
}

async function refund(tenantId: string, branchId: string, orderId: string, byUserId: string, total: string, vat: string, kind: "full" | "partial" = "full") {
  await withTenant(tenantId, (tx) => tx.insert(refunds).values({
    tenantId, orderId, branchId, kind, reasonCode: "other", totalAmount: total, vatAmount: vat, byUserId,
    clientRefundId: crypto.randomUUID(),
  }));
}

describe("funnel net revenue", () => {
  it("is the goods value net of VAT and delivery", async () => {
    const o = await completedOrder("nr-plain", { subtotal: "200", vat: "28", delivery: "30", total: "258" });
    const today = localToday(o.tenant.timezone);
    expect((await getFunnelReport(o.tenant.id, { from: today, to: today })).orders.netRevenue).toBe(200);
  });

  it("nets a full refund of a delivery order to exactly zero, never below", async () => {
    const o = await completedOrder("nr-full", { subtotal: "200", vat: "28", delivery: "30", total: "258" });
    await refund(o.tenant.id, o.branch.id, o.orderId, o.owner.id, "258", "28");
    const today = localToday(o.tenant.timezone);
    const report = await getFunnelReport(o.tenant.id, { from: today, to: today });
    expect(report.orders.netRevenue).toBe(0);
    expect(report.sources.find((s) => s.campaign === "eid")!.netRevenue).toBe(0);
  });

  it("takes a partial refund from the goods in proportion", async () => {
    const o = await completedOrder("nr-part", { subtotal: "200", vat: "28", delivery: "30", total: "258" });
    // Half the order's net value back (115 of 230 net of VAT): half the goods.
    await refund(o.tenant.id, o.branch.id, o.orderId, o.owner.id, "129", "14", "partial");
    const today = localToday(o.tenant.timezone);
    expect((await getFunnelReport(o.tenant.id, { from: today, to: today })).orders.netRevenue).toBe(100);
  });

  it("excludes the service charge and its VAT when prices include VAT", async () => {
    // 100 goods + 10 service, VAT 14% included in both (13.51), no delivery.
    const o = await completedOrder("nr-svc", { subtotal: "100", vat: "13.51", delivery: "0", total: "110", service: "10" });
    const today = localToday(o.tenant.timezone);
    expect((await getFunnelReport(o.tenant.id, { from: today, to: today })).orders.netRevenue).toBe(87.72);
  });

  it("is precomputed into the order rollup, refunds included, and re-rolled when a refund lands later", async () => {
    const o = await completedOrder("nr-roll", { subtotal: "200", vat: "28", delivery: "30", total: "258" });
    const tomorrow = new Date(Date.now() + 36 * 60 * 60_000);
    await rollUpAndPurgeFunnel(tomorrow);
    const read = async () => (await withTenant(o.tenant.id, (tx) => tx.select().from(funnelOrderDaily)))
      .map((r) => [r.source, r.campaign, r.ordersPlaced, r.ordersCompleted, Number(r.netRevenue)]);
    expect(await read()).toEqual([["facebook", "eid", 1, 1, 200]]);
    await refund(o.tenant.id, o.branch.id, o.orderId, o.owner.id, "258", "28");
    await rollUpAndPurgeFunnel(tomorrow);
    expect(await read()).toEqual([["facebook", "eid", 1, 1, 0]]);
  });
});
