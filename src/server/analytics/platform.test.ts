// src/server/analytics/platform.test.ts
import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { plans, planPrices, subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans } from "@/server/subscription";
import { registerTenant } from "@/server/onboarding/service";
import { users } from "@/server/auth/schema";
import { invoices } from "@/server/billing/schema";
import { createPlanInvoice, submitInvoiceProof, confirmInvoice } from "@/server/billing/service";
import { cancelSubscription } from "@/server/platform/service";
import type { BillingTermKey } from "@/shared/billing-terms";
import {
  getPlatformSignups, getTenantsByStatus, getPlatformMrr, getTrialsEndingSoon,
  getPlatformMrrTrend, getPlatformMrrTrends, getPlatformMrrByCurrency,
} from "./platform";

describe("platform analytics", () => {
  it("aggregates tenants by status and counts signups + mrr", async () => {
    await seedDefaultPlans();
    await registerTenant({ restaurantName: "Stats Co", slug: "stats-co", country: "EG", ownerName: "S", email: "s@stats.com", password: "x", vertical: "restaurant" });

    const byStatus = await getTenantsByStatus();
    expect(byStatus.find((r) => r.status === "trial")!.count).toBeGreaterThanOrEqual(1);

    const signups = await getPlatformSignups(30);
    expect(signups.length).toBeGreaterThan(0);

    const mrr = await getPlatformMrr();
    expect(mrr).toBeGreaterThanOrEqual(0);

    const ending = await getTrialsEndingSoon(30);
    expect(ending).toBeGreaterThanOrEqual(0);
  });

  // This query is what the admin overview page crashed on: it joins
  // subscriptions on a created_at column the table never had, so the whole
  // page threw. Nothing exercised it, so the suite stayed green.
  it("builds an MRR trend series across the requested window", async () => {
    await seedDefaultPlans();
    await registerTenant({ restaurantName: "Trend Co", slug: "trend-co", country: "EG", ownerName: "T", email: "t@trend.com", password: "x", vertical: "restaurant" });

    const trend = await getPlatformMrrTrend(30);

    expect(trend.length).toBeGreaterThan(0);
    expect(trend.every((p) => Number.isFinite(p.mrr) && p.mrr >= 0)).toBe(true);
    // Ordered oldest → newest, so the series can be plotted directly.
    const days = trend.map((p) => new Date(p.day).getTime());
    expect(days).toEqual([...days].sort((a, b) => a - b));
  });

  it("returns plain dates, so the MRR axis matches the signups chart", async () => {
    // Both series feed X axes on the same admin overview screen. generate_series
    // yields timestamptz, so without a cast this renders 31 labels like
    // "2026-07-25 11:10:10.978+03" beside the signups chart's clean dates.
    await seedDefaultPlans();
    await registerTenant({ restaurantName: "Axis Co", slug: "axis-co", country: "EG", ownerName: "A", email: "a@axis.com", password: "x", vertical: "restaurant" });

    const [trend, signups] = [await getPlatformMrrTrend(30), await getPlatformSignups(30)];

    expect(trend[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(signups[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

const DAY = 24 * 60 * 60 * 1000;
let n = 0;

async function tenant(country: "EG" | "SA" = "EG") {
  await seedDefaultPlans();
  const i = n++;
  const { tenantId } = await registerTenant({
    restaurantName: `Mrr ${i}`, slug: `mrr-${i}`, country, ownerName: "O", email: `o${i}@mrr.test`, password: "x", vertical: "restaurant",
  });
  return tenantId;
}

const planId = async (key: string) => (await db.select().from(plans).where(eq(plans.key, key)).limit(1))[0].id;

async function admin() {
  const [a] = await db.insert(users).values({ tenantId: null, name: "Root", email: `root-${crypto.randomUUID()}@serveos.com` }).returning();
  return a.id;
}

/** The real path: invoice → proof → admin confirmation. */
async function pay(tenantId: string, planKey: string, term: BillingTermKey) {
  const inv = await createPlanInvoice(tenantId, await planId(planKey), { term });
  await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
  return confirmInvoice(tenantId, inv.id, await admin());
}

describe("platform MRR", () => {
  it("counts only paid, active subscriptions, each normalised to one month", async () => {
    await pay(await tenant(), "pro", "annual");        // 4790 / 12
    await pay(await tenant(), "growth", "quarterly");  // 2097 / 3
    // A trial on a paid plan, and a subscription an admin forced active without
    // an invoice: neither has paid anything, so neither is revenue.
    const trialing = await tenant();
    await db.update(subscriptions).set({ planId: await planId("pro") }).where(eq(subscriptions.tenantId, trialing));
    const comped = await tenant();
    await db.update(subscriptions).set({ planId: await planId("enterprise"), status: "active" }).where(eq(subscriptions.tenantId, comped));

    expect(await getPlatformMrr()).toBeCloseTo(4790 / 12 + 2097 / 3, 2);
  });

  it("equals the monthly-normalised sum of confirmed invoices", async () => {
    await pay(await tenant(), "pro", "halfYearly");
    await pay(await tenant(), "enterprise", "annual");
    await pay(await tenant(), "growth", "quarterly");
    // An invoice that was raised but never confirmed is not revenue.
    await createPlanInvoice(await tenant(), await planId("enterprise"), { term: "annual" });

    const confirmed = await db.select().from(invoices).where(eq(invoices.status, "paid"));
    const expected = confirmed.reduce((sum, inv) => sum + Number(inv.amount) / inv.termMonths, 0);

    expect(confirmed).toHaveLength(3);
    expect(await getPlatformMrr()).toBeCloseTo(expected, 2);
  });

  it("keeps currencies apart instead of adding riyals to pounds", async () => {
    await pay(await tenant("EG"), "pro", "quarterly");
    const saudi = await tenant("SA");
    // SAR is seeded provisional (not self-serve); here the owner has confirmed it.
    await db.update(planPrices).set({ provisional: false }).where(eq(planPrices.currency, "SAR"));
    await pay(saudi, "pro", "quarterly");

    expect(await getPlatformMrr("EGP")).toBe(499);
    expect(await getPlatformMrr("SAR")).toBe(39);
    expect(await getPlatformMrrByCurrency()).toEqual([{ currency: "EGP", mrr: 499 }, { currency: "SAR", mrr: 39 }]);
  });

  it("counts an upgrade once, at the new plan's full price — the credit carried over is revenue already received", async () => {
    const t = await tenant();
    await pay(t, "pro", "quarterly");
    const upgrade = await pay(t, "growth", "quarterly");
    // The upgrade invoice asked for less than 2097 because unused Starter time was credited…
    expect(Number(upgrade.credit)).toBeGreaterThan(1490);
    expect(Number(upgrade.amount) + Number(upgrade.credit)).toBe(2097);
    // …but the tenant is on Growth, and Growth is 699 a month.
    expect(await getPlatformMrr()).toBe(699);
  });

  it("does not count a paid-for downgrade until it takes effect", async () => {
    const t = await tenant();
    await pay(t, "growth", "quarterly");
    await pay(t, "pro", "quarterly"); // scheduled for the end of the Growth period
    expect(await getPlatformMrr()).toBe(699);
  });

  it("stops counting a subscription the moment it is canceled", async () => {
    const t = await tenant();
    await pay(t, "pro", "quarterly");
    await cancelSubscription(t, await admin());
    expect(await getPlatformMrr()).toBe(0);
  });
});

describe("platform MRR trend", () => {
  /** A confirmed invoice with a period in the past, as history left it. */
  async function paidInvoice(tenantId: string, amount: string, termMonths: number, startDaysAgo: number, endDaysAgo: number) {
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1);
    const start = new Date(Date.now() - startDaysAgo * DAY);
    await db.insert(invoices).values({
      tenantId, subscriptionId: sub.id, planId: await planId("pro"), amount, currency: "EGP",
      termMonths, status: "paid", paidAt: start, periodStart: start, periodEnd: new Date(Date.now() - endDaysAgo * DAY),
    });
  }

  it("counts a payment only from the day its period began", async () => {
    await paidInvoice(await tenant(), "1497.00", 3, 10, -80);

    const trend = await getPlatformMrrTrend(30);

    expect(trend[0].mrr).toBe(0);
    expect(trend.at(-1)!.mrr).toBe(499);
  });

  it("reads history from stored invoices: a subscription that has since lapsed still counts on the days it was paid for", async () => {
    const t = await tenant();
    await paidInvoice(t, "499.00", 1, 25, 5);
    await db.update(subscriptions).set({ status: "past_due" }).where(eq(subscriptions.tenantId, t));

    const trend = await getPlatformMrrTrend(30);

    // 30 days ago: not yet paid. 15 days ago: inside the paid period. Today: lapsed.
    expect(trend[0].mrr).toBe(0);
    expect(trend[15].mrr).toBe(499);
    expect(trend.at(-1)!.mrr).toBe(0);
    expect(await getPlatformMrr()).toBe(0);
  });

  it("ends on the same figure the headline MRR reports", async () => {
    await pay(await tenant(), "pro", "annual");
    const trend = await getPlatformMrrTrend(30);
    expect(trend.at(-1)!.mrr).toBe(await getPlatformMrr());
  });

  it("builds one series per currency that has revenue", async () => {
    await pay(await tenant("EG"), "pro", "quarterly");
    const saudi = await tenant("SA");
    await db.update(planPrices).set({ provisional: false }).where(eq(planPrices.currency, "SAR"));
    await pay(saudi, "pro", "quarterly");

    const trends = await getPlatformMrrTrends(7);

    expect(trends.map((t) => t.currency)).toEqual(["EGP", "SAR"]);
    expect(trends[0].points.at(-1)!.mrr).toBe(499);
    expect(trends[1].points.at(-1)!.mrr).toBe(39);
    expect(trends[1].points[0].mrr).toBe(0);
    expect(trends[0].points).toHaveLength(8);
  });

  it("still returns an EGP series when there is no revenue at all", async () => {
    const trends = await getPlatformMrrTrends(7);
    expect(trends.map((t) => t.currency)).toEqual(["EGP"]);
    expect(trends[0].points.every((p) => p.mrr === 0)).toBe(true);
  });
});
