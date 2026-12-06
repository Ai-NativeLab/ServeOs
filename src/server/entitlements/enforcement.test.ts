import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { subscriptions, usageCounters } from "@/server/subscription/schema";
import { notifications, notificationOutbox } from "@/server/notifications/schema";
import { auditEvents } from "@/server/audit/schema";
import { registerTenant } from "@/server/onboarding/service";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { invoices } from "@/server/billing/schema";
import { plans } from "@/server/subscription/schema";
import {
  checkQuota, hasFeature, checkUsage, getUsage, getEffectivePlan, meterUsage, incrementUsage, usagePeriodStart,
} from "./service";
import { QuotaExceededError } from "./errors";

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const ahead = (days: number) => new Date(Date.now() + days * DAY);

async function tenantOn(planKey: string, slug = "ent") {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await startTrial(t.id, planKey);
  return t;
}

const patchSub = (tenantId: string, patch: Partial<typeof subscriptions.$inferInsert>) =>
  db.update(subscriptions).set(patch).where(eq(subscriptions.tenantId, tenantId));

describe("what a tenant is entitled to follows what it has paid for", () => {
  it("gives a running trial the plan it is trialling", async () => {
    const t = await tenantOn("pro");
    expect(await hasFeature(t.id, "whatsapp")).toBe(true);
    expect((await getEffectivePlan(t.id)).lapsed).toBe(false);
  });

  it("drops an unpaid trial to the Free plan's features and limits on its end date", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { trialEndsAt: ago(0.01) });

    expect(await hasFeature(t.id, "whatsapp")).toBe(false);
    // Free allows one branch; Starter allowed three.
    await expect(checkQuota(t.id, "branches", 1)).rejects.toBeInstanceOf(QuotaExceededError);
    const effective = await getEffectivePlan(t.id);
    expect(effective.lapsed).toBe(true);
    expect(effective.plan.key).toBe("basic");
    expect(effective.subscribedPlan.key).toBe("pro");
  });

  it("keeps the storefront taking orders after the trial lapses", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { trialEndsAt: ago(30), status: "suspended" });
    expect(await hasFeature(t.id, "online_ordering")).toBe(true);
  });

  it("keeps a paid plan while its period runs", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { status: "active", currentPeriodStart: ago(10), currentPeriodEnd: ahead(80) });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("pro");
  });

  it("keeps a lapsed paid plan through the seven-day grace period, then drops it to Free", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { status: "past_due", currentPeriodStart: ago(96), currentPeriodEnd: ago(6) });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("pro");

    await patchSub(t.id, { currentPeriodEnd: ago(8) });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("basic");
  });

  it("holds the plan while a payment proof submitted in time awaits verification", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { status: "past_due", currentPeriodStart: ago(100), currentPeriodEnd: ago(10) }); // grace ended 3 days ago
    expect((await getEffectivePlan(t.id)).plan.key).toBe("basic");

    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, t.id));
    const [inv] = await db.insert(invoices).values({
      tenantId: t.id, subscriptionId: sub.id, planId: sub.planId, amount: "1497.00", currency: "EGP", termMonths: 3,
      status: "pending_verification", paymentReference: "REF", proofSubmittedAt: ago(5), // inside the grace period
    }).returning();
    const held = await getEffectivePlan(t.id);
    expect(held.plan.key).toBe("pro");
    expect(held).toMatchObject({ lapsed: false, paymentPending: true });

    // Rejected (or voided): nothing is pending any more, so the dates decide again.
    await db.update(invoices).set({ status: "void" }).where(eq(invoices.id, inv.id));
    expect((await getEffectivePlan(t.id)).plan.key).toBe("basic");
  });

  it("does not hand the plan back for a proof submitted after it had already lapsed", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { trialEndsAt: ago(3) });
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, t.id));
    await db.insert(invoices).values({
      tenantId: t.id, subscriptionId: sub.id, planId: sub.planId, amount: "1497.00", currency: "EGP", termMonths: 3,
      status: "pending_verification", paymentReference: "REF", proofSubmittedAt: ago(1),
    });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("basic");
  });

  it("reads a paid-for downgrade as applied from the day the old period ended, job or no job", async () => {
    const t = await tenantOn("growth");
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    const pending = { pendingPlanId: pro.id, pendingTermMonths: 3, pendingPeriodEnd: ahead(89) };
    await patchSub(t.id, { status: "active", currentPeriodStart: ago(80), currentPeriodEnd: ahead(1), ...pending });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("growth"); // still paid for

    await patchSub(t.id, { currentPeriodEnd: ago(1) });
    const effective = await getEffectivePlan(t.id);
    expect(effective.plan.key).toBe("pro");
    expect(effective.lapsed).toBe(false);
    expect(effective.subscription.currentPeriodEnd!.getTime()).toBe(pending.pendingPeriodEnd.getTime());
  });

  it("treats a canceled subscription as Free", async () => {
    const t = await tenantOn("pro");
    await patchSub(t.id, { status: "canceled", currentPeriodEnd: ahead(30) });
    expect((await getEffectivePlan(t.id)).plan.key).toBe("basic");
  });
});

describe("monthly usage caps have a grace band", () => {
  // Free: 200 orders a month, so the 10% grace band ends at 220.
  it("reports ok, approaching, in-grace and exceeded as usage climbs", async () => {
    const t = await tenantOn("basic");
    expect(await getUsage(t.id, "orders")).toMatchObject({ used: 0, limit: 200, graceLimit: 220, state: "ok" });
    await incrementUsage(t.id, "orders", 160);
    expect((await getUsage(t.id, "orders")).state).toBe("warning");
    await incrementUsage(t.id, "orders", 40);
    expect((await getUsage(t.id, "orders")).state).toBe("grace");
    await incrementUsage(t.id, "orders", 20);
    expect((await getUsage(t.id, "orders")).state).toBe("exceeded");
  });

  it("lets checkUsage pass inside the grace band and refuse beyond it", async () => {
    const t = await tenantOn("basic");
    await incrementUsage(t.id, "orders", 219);
    await expect(checkUsage(t.id, "orders")).resolves.toBeUndefined();
    await incrementUsage(t.id, "orders", 1);
    await expect(checkUsage(t.id, "orders")).rejects.toBeInstanceOf(QuotaExceededError);
  });
});

describe("the usage counter is atomic and keyed to the tenant's month", () => {
  it("counts every one of a burst of concurrent increments, in one row", async () => {
    const t = await tenantOn("basic");
    await Promise.all(Array.from({ length: 40 }, () => incrementUsage(t.id, "orders")));
    const rows = await db.select().from(usageCounters).where(eq(usageCounters.tenantId, t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].count).toBe(40);
  });

  it("starts the month at midnight where the tenant is, not on the server's clock", async () => {
    await seedDefaultPlans();
    const [t] = await db.insert(tenants).values({ slug: "riyadh", name: "T", country: "SA", timezone: "Asia/Riyadh" }).returning();
    await startTrial(t.id, "basic");
    await incrementUsage(t.id, "orders");
    const [row] = await db.select().from(usageCounters).where(eq(usageCounters.tenantId, t.id));
    expect(row.periodStart.getTime()).toBe(usagePeriodStart("Asia/Riyadh").getTime());
    // Local midnight in Riyadh is 21:00 UTC the evening before.
    expect(row.periodStart.toISOString()).toMatch(/T21:00:00\.000Z$/);
    expect((await getUsage(t.id, "orders")).used).toBe(1);
  });
});

describe("metering tells the merchant as a cap approaches", () => {
  async function registered() {
    await seedDefaultPlans();
    return registerTenant({ restaurantName: "Meter Co", slug: "meter-co", country: "EG", ownerName: "M", email: "m@meter.co", password: "x", vertical: "restaurant" });
  }
  const feed = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notifications));

  it("raises one in-app alert and one owner email at each level, never twice", async () => {
    const { tenantId } = await registered();
    await incrementUsage(tenantId, "orders", 158);
    await meterUsage(tenantId, "orders"); // 159 — nothing yet
    expect(await feed(tenantId)).toHaveLength(0);

    await meterUsage(tenantId, "orders"); // 160 = 80%
    await meterUsage(tenantId, "orders"); // 161 — same level, silent
    let rows = await feed(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toMatch(/80%/);

    await incrementUsage(tenantId, "orders", 38);
    await meterUsage(tenantId, "orders"); // 200 = cap reached
    await incrementUsage(tenantId, "orders", 19);
    await meterUsage(tenantId, "orders"); // 220 = grace used up
    rows = await feed(tenantId);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.targetRole === "owner")).toBe(true);

    const emails = await withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
    expect(emails).toHaveLength(3);
    expect(emails.every((e) => e.toEmail === "m@meter.co")).toBe(true);

    const [counter] = await db.select().from(usageCounters).where(eq(usageCounters.tenantId, tenantId));
    expect(counter.count).toBe(220);
  });

  it("sends each threshold's alert once even when concurrent orders cross it together", async () => {
    const { tenantId } = await registered();
    await incrementUsage(tenantId, "orders", 157);

    // Eight orders land at once: 158…165, crossing 80% (160) four times over.
    await Promise.all(Array.from({ length: 8 }, () => meterUsage(tenantId, "orders")));

    expect(await feed(tenantId)).toHaveLength(1);
    expect(await withTenant(tenantId, (tx) => tx.select().from(notificationOutbox))).toHaveLength(1);
    const alerts = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "usage.alert_raised")));
    expect(alerts).toHaveLength(1);
  });

  it("does not repeat an alert when usage keeps climbing inside the same band", async () => {
    const { tenantId } = await registered();
    await incrementUsage(tenantId, "orders", 199);
    for (let i = 0; i < 12; i++) await meterUsage(tenantId, "orders"); // 200…211, all inside the grace band
    expect(await feed(tenantId)).toHaveLength(1);
  });
});
