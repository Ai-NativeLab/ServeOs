import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { splitStatements } from "@/db/migration-sql";
import { tenants } from "@/server/tenancy/schema";
import { plans, subscriptions, usageCounters } from "./schema";
import { seedDefaultPlans } from "./plans.seed";

/**
 * These run the SQL of drizzle/0057 itself — the statements between its marker
 * comments — not a copy of it. The migration is what ships; a test of a
 * re-typed version would prove nothing about it.
 */
const MIGRATION = readFileSync("drizzle/0057_loud_havok.sql", "utf8");

function block(name: string): string[] {
  const begin = MIGRATION.indexOf(`-- ${name}:begin`);
  const end = MIGRATION.indexOf(`-- ${name}:end`);
  if (begin < 0 || end < 0) throw new Error(`migration block not found: ${name}`);
  return splitStatements(MIGRATION.slice(begin, end));
}

const DAY = 24 * 60 * 60 * 1000;
const from = (days: number) => new Date(Date.now() + days * DAY);
let n = 0;

async function sub(planKey: string, values: Partial<typeof subscriptions.$inferInsert>) {
  const [t] = await db.insert(tenants).values({ slug: `rollout-${n++}`, name: "T", country: "EG" }).returning();
  const [plan] = await db.select().from(plans).where(eq(plans.key, planKey)).limit(1);
  const [row] = await db.insert(subscriptions).values({ tenantId: t.id, planId: plan.id, ...values }).returning();
  return row.id;
}
const read = async (id: string) => (await db.select().from(subscriptions).where(eq(subscriptions.id, id)))[0];
const daysFromNow = (d: Date | null) => (d!.getTime() - Date.now()) / DAY;

describe("migration 0057 — rollout grace for subscriptions that predate expiry", () => {
  it("gives lapsed and open-ended paid subscriptions 30 days, and leaves everything else alone", async () => {
    await seedDefaultPlans();
    const lapsed = await sub("pro", { status: "active", currentPeriodStart: from(-200), currentPeriodEnd: from(-170) });
    const forced = await sub("growth", { status: "active", currentPeriodEnd: null });
    const overdue = await sub("pro", { status: "past_due", currentPeriodStart: from(-60), currentPeriodEnd: from(-30) });
    const current = await sub("pro", { status: "active", currentPeriodStart: from(-10), currentPeriodEnd: from(80) });
    const free = await sub("basic", { status: "active", currentPeriodEnd: null });
    const canceled = await sub("pro", { status: "canceled", currentPeriodEnd: from(-30) });
    const trialOver = await sub("pro", { status: "trialing", trialEndsAt: from(-40) });
    const trialRunning = await sub("pro", { status: "trialing", trialEndsAt: from(5) });
    const freeTrialOver = await sub("basic", { status: "trialing", trialEndsAt: from(-40) });
    const before = { current: await read(current), free: await read(free), canceled: await read(canceled), trialRunning: await read(trialRunning), freeTrialOver: await read(freeTrialOver) };

    for (const statement of block("rollout-grace")) await db.execute(sql.raw(statement));

    // Lapsed months ago: 30 days from now, start untouched.
    const l = await read(lapsed);
    expect(l.status).toBe("active");
    expect(daysFromNow(l.currentPeriodEnd)).toBeCloseTo(30, 1);
    expect(daysFromNow(l.currentPeriodStart)).toBeCloseTo(-200, 1);
    // Forced active with no period at all: gets a start and an end.
    const f = await read(forced);
    expect(daysFromNow(f.currentPeriodEnd)).toBeCloseTo(30, 1);
    expect(daysFromNow(f.currentPeriodStart)).toBeCloseTo(0, 1);
    // Already past_due: back to active with the same 30 days.
    const o = await read(overdue);
    expect(o.status).toBe("active");
    expect(daysFromNow(o.currentPeriodEnd)).toBeCloseTo(30, 1);
    // A paid-plan trial that already ran out: 30 more days of trial.
    const t = await read(trialOver);
    expect(t.status).toBe("trialing");
    expect(daysFromNow(t.trialEndsAt)).toBeCloseTo(30, 1);

    // Untouched: a period still running, the Free plan, a cancellation, a live trial.
    expect(await read(current)).toEqual(before.current);
    expect(await read(free)).toEqual(before.free);
    expect(await read(canceled)).toEqual(before.canceled);
    expect(await read(trialRunning)).toEqual(before.trialRunning);
    expect(await read(freeTrialOver)).toEqual(before.freeTrialOver);
  });
});

describe("migration 0057 — usage counter cleanup", () => {
  it("re-keys counters to the tenant's month and folds duplicate rows into one", async () => {
    const [cairo] = await db.insert(tenants).values({ slug: "usage-cairo", name: "T", country: "EG", timezone: "Africa/Cairo" }).returning();
    const [riyadh] = await db.insert(tenants).values({ slug: "usage-riyadh", name: "T", country: "SA", timezone: "Asia/Riyadh" }).returning();
    const utcMonthStart = new Date("2026-03-01T00:00:00Z"); // how a UTC server keyed March

    // The unique index is what forbids the duplicates this cleanup exists for,
    // so it is dropped inside one transaction that is then rolled back.
    class Rollback extends Error {}
    let rows: (typeof usageCounters.$inferSelect)[] = [];
    await db.transaction(async (tx) => {
      await tx.execute(sql`DROP INDEX "usage_counters_tenant_metric_period"`);
      await tx.insert(usageCounters).values([
        { tenantId: cairo.id, metric: "orders", periodStart: utcMonthStart, count: 40, alertLevel: 0 },
        { tenantId: cairo.id, metric: "orders", periodStart: utcMonthStart, count: 3, alertLevel: 1 },
        { tenantId: cairo.id, metric: "messages", periodStart: utcMonthStart, count: 7, alertLevel: 0 },
        { tenantId: riyadh.id, metric: "orders", periodStart: utcMonthStart, count: 5, alertLevel: 0 },
      ]);
      for (const statement of block("usage-merge")) await tx.execute(sql.raw(statement));
      rows = await tx.select().from(usageCounters);
      throw new Rollback();
    }).catch((e: unknown) => { if (!(e instanceof Rollback)) throw e; });

    const of = (tenantId: string, metric: string) => rows.filter((r) => r.tenantId === tenantId && r.metric === metric);
    // Two rows for Cairo's March orders became one: counts summed, highest alert kept.
    expect(of(cairo.id, "orders")).toHaveLength(1);
    expect(of(cairo.id, "orders")[0]).toMatchObject({ count: 43, alertLevel: 1 });
    expect(of(cairo.id, "messages")[0].count).toBe(7);
    // March starts at local midnight: 22:00 UTC on 28 Feb in Cairo, 21:00 UTC in Riyadh.
    expect(of(cairo.id, "orders")[0].periodStart.toISOString()).toBe("2026-02-28T22:00:00.000Z");
    expect(of(riyadh.id, "orders")[0].periodStart.toISOString()).toBe("2026-02-28T21:00:00.000Z");
    // And the index is back, the transaction having rolled back.
    const { rows: idx } = await db.execute(sql`SELECT 1 FROM pg_indexes WHERE indexname = 'usage_counters_tenant_metric_period'`);
    expect(idx).toHaveLength(1);
  });
});
