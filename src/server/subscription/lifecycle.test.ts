import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notifications, notificationOutbox } from "@/server/notifications/schema";
import { registerTenant } from "@/server/onboarding/service";
import { hasFeature } from "@/server/entitlements";
import { plans, subscriptions } from "./schema";
import { seedDefaultPlans } from "./plans.seed";
import { runSubscriptionLifecycle } from "./lifecycle";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const from = (days: number) => new Date(NOW.getTime() + days * DAY);

let n = 0;
/** A registered tenant (owner with an email) moved onto `planKey`. */
async function tenantOn(planKey: string, patch: Partial<typeof subscriptions.$inferInsert>) {
  await seedDefaultPlans();
  const i = n++;
  const { tenantId } = await registerTenant({
    restaurantName: `Life ${i}`, slug: `life-${i}`, country: "EG", ownerName: "O",
    email: `owner${i}@life.test`, password: "x", vertical: "restaurant",
  });
  const [plan] = await db.select().from(plans).where(eq(plans.key, planKey)).limit(1);
  await db.update(subscriptions).set({ planId: plan.id, ...patch }).where(eq(subscriptions.tenantId, tenantId));
  return tenantId;
}

const sub = async (tenantId: string) =>
  (await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1))[0];
const emails = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
const feed = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notifications));

describe("subscription lifecycle job", () => {
  it("ends an unpaid trial on a paid plan: past_due, paid features gone, owner told", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(-0.5) });
    expect(await hasFeature(tenantId, "whatsapp")).toBe(false); // already gone on the end date, job or no job

    const result = await runSubscriptionLifecycle(NOW);

    expect(result.trialsEnded).toBe(1);
    expect((await sub(tenantId)).status).toBe("past_due");
    expect(await hasFeature(tenantId, "whatsapp")).toBe(false);
    const mail = await emails(tenantId);
    expect(mail).toHaveLength(1);
    expect(mail[0].toEmail).toMatch(/@life\.test$/);
    expect(mail[0].subject).toMatch(/trial has ended/i);
    // The outbox email is rendered from the payload alone, so the explanation
    // and the way back have to travel in it.
    expect(String(mail[0].payload.Details)).toMatch(/still open and taking orders/);
    expect(String(mail[0].payload["What to do"])).toMatch(/Settings → Billing/);
    expect(await feed(tenantId)).toHaveLength(1);
  });

  it("moves the status through transition(), leaving a system audit event", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(-1) });
    await runSubscriptionLifecycle(NOW);
    const events = await withTenant(tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, "subscription.status_changed"))));
    expect(events).toHaveLength(1);
    expect(events[0].actorType).toBe("system");
    expect(events[0].metadata).toMatchObject({ before: "trialing", after: "past_due" });
  });

  it("completes a trial on the Free plan as active, with nothing to pay and no email", async () => {
    const tenantId = await tenantOn("basic", { status: "trialing", trialEndsAt: from(-1) });
    const result = await runSubscriptionLifecycle(NOW);
    expect(result.freeTrialsCompleted).toBe(1);
    expect((await sub(tenantId)).status).toBe("active");
    expect(await emails(tenantId)).toHaveLength(0);
  });

  it("reminds the owner three days and one day before a paid trial ends, once each", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(2.5) });
    await runSubscriptionLifecycle(NOW);
    await runSubscriptionLifecycle(NOW); // the same day again — no second email
    expect(await emails(tenantId)).toHaveLength(1);
    expect((await sub(tenantId)).status).toBe("trialing");

    await runSubscriptionLifecycle(from(2)); // now half a day left
    const mail = await emails(tenantId);
    expect(mail).toHaveLength(2);
    expect(mail.every((m) => /trial ends/i.test(m.subject))).toBe(true);
  });

  it("leaves a trial with more than three days to run alone", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(10) });
    const result = await runSubscriptionLifecycle(NOW);
    expect(result).toMatchObject({ reminders: 0, trialsEnded: 0 });
    expect(await emails(tenantId)).toHaveLength(0);
  });

  it("reminds before a paid period ends, then marks it past_due when it does", async () => {
    const tenantId = await tenantOn("pro", { status: "active", currentPeriodStart: from(-85), currentPeriodEnd: from(5) });
    expect((await runSubscriptionLifecycle(NOW)).reminders).toBe(1);
    expect((await emails(tenantId))[0].subject).toMatch(/renews|renewal/i);

    const later = await runSubscriptionLifecycle(from(5.5));
    expect(later.lapsed).toBe(1);
    expect((await sub(tenantId)).status).toBe("past_due");
  });

  it("suspends a past_due subscription once the seven-day grace period is over", async () => {
    const paid = await tenantOn("pro", { status: "past_due", currentPeriodStart: from(-100), currentPeriodEnd: from(-8) });
    const inGrace = await tenantOn("pro", { status: "past_due", currentPeriodStart: from(-100), currentPeriodEnd: from(-3) });
    const neverPaid = await tenantOn("pro", { status: "past_due", trialEndsAt: from(-9) });

    const result = await runSubscriptionLifecycle(NOW);

    expect(result.suspended).toBe(2);
    expect((await sub(paid)).status).toBe("suspended");
    expect((await sub(neverPaid)).status).toBe("suspended");
    expect((await sub(inGrace)).status).toBe("past_due");
  });

  it("does nothing to an active subscription inside its period or one with no period at all", async () => {
    const running = await tenantOn("pro", { status: "active", currentPeriodStart: from(-10), currentPeriodEnd: from(80) });
    const comped = await tenantOn("pro", { status: "active", currentPeriodEnd: null });
    await runSubscriptionLifecycle(NOW);
    expect((await sub(running)).status).toBe("active");
    expect((await sub(comped)).status).toBe("active");
  });
});
