import { describe, it, expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notifications, notificationOutbox } from "@/server/notifications/schema";
import { registerTenant } from "@/server/onboarding/service";
import { hasFeature } from "@/server/entitlements";
import { users } from "@/server/auth/schema";
import { invoices } from "@/server/billing/schema";
import { confirmInvoice, rejectInvoice } from "@/server/billing/service";
import { plans, subscriptions, subscriptionNotices } from "./schema";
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

  it("says until which date an overdue plan is kept", async () => {
    const tenantId = await tenantOn("pro", { status: "active", currentPeriodStart: from(-92), currentPeriodEnd: from(-2) });
    await runSubscriptionLifecycle(NOW);
    const [mail] = await emails(tenantId);
    expect(mail.subject).toMatch(/overdue/i);
    expect(mail.payload["Plan kept until"]).toBe(from(5).toISOString().slice(0, 10));
  });

  it("goes straight to paused, with one truthful email, when the grace period is already over", async () => {
    const tenantId = await tenantOn("pro", { status: "active", currentPeriodStart: from(-120), currentPeriodEnd: from(-30) });
    const result = await runSubscriptionLifecycle(NOW);
    expect(result).toMatchObject({ lapsed: 1, suspended: 1 });
    expect((await sub(tenantId)).status).toBe("suspended");
    const mail = await emails(tenantId);
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toMatch(/paused/i);
  });
});

describe("the job is idempotent per subscription, notice and period", () => {
  it("sends one email and makes one transition when two runs race", async () => {
    const ended = await tenantOn("pro", { status: "trialing", trialEndsAt: from(-1) });
    const reminding = await tenantOn("pro", { status: "trialing", trialEndsAt: from(2.5) });

    const [a, b] = await Promise.all([runSubscriptionLifecycle(NOW), runSubscriptionLifecycle(NOW)]);

    expect(a.trialsEnded + b.trialsEnded).toBe(1);
    expect(a.reminders + b.reminders).toBe(1);
    expect(a.errors + b.errors).toBe(0);
    expect(await emails(ended)).toHaveLength(1);
    expect(await emails(reminding)).toHaveLength(1);
    const transitions = await withTenant(ended, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, ended), eq(auditEvents.action, "subscription.status_changed"))));
    expect(transitions).toHaveLength(1);
  });

  it("records each notice once in the ledger, keyed by the period it is about", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(2.5) });
    await runSubscriptionLifecycle(NOW);
    await runSubscriptionLifecycle(NOW);
    const ledger = await withTenant(tenantId, (tx) => tx.select().from(subscriptionNotices));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ kind: "trial_3d", periodKey: from(2.5).toISOString() });
  });

  it("reminds again for a NEW period after a renewal", async () => {
    const tenantId = await tenantOn("pro", { status: "active", currentPeriodStart: from(-85), currentPeriodEnd: from(5) });
    await runSubscriptionLifecycle(NOW);
    // Renewed: the period now ends three months later, and its own reminder is due then.
    await db.update(subscriptions).set({ currentPeriodEnd: from(95) }).where(eq(subscriptions.tenantId, tenantId));
    await runSubscriptionLifecycle(from(90));
    expect(await emails(tenantId)).toHaveLength(2);
  });

  it("keeps the status change and the email together: neither survives a failed step", async () => {
    const tenantId = await tenantOn("pro", { status: "trialing", trialEndsAt: from(-1) });
    // Make the notification insert fail AFTER the status change in the same
    // transaction: the whole step must roll back, not just the email.
    await db.execute(sql`ALTER TABLE notifications ADD CONSTRAINT lifecycle_test_block CHECK (entity_type <> 'subscription') NOT VALID`);
    try {
      const result = await runSubscriptionLifecycle(NOW);
      expect(result.errors).toBe(1);
      expect(result.trialsEnded).toBe(0);
      expect((await sub(tenantId)).status).toBe("trialing");
      expect(await withTenant(tenantId, (tx) => tx.select().from(subscriptionNotices))).toHaveLength(0);
    } finally {
      await db.execute(sql`ALTER TABLE notifications DROP CONSTRAINT lifecycle_test_block`);
    }
    // With the fault gone, the next run does the whole thing.
    expect((await runSubscriptionLifecycle(NOW)).trialsEnded).toBe(1);
    expect((await sub(tenantId)).status).toBe("past_due");
    expect(await feed(tenantId)).toHaveLength(1);
  });
});

describe("a payment awaiting verification pauses the overdue path", () => {
  async function pendingInvoice(tenantId: string, proofSubmittedAt: Date) {
    const s = await sub(tenantId);
    const [inv] = await db.insert(invoices).values({
      tenantId, subscriptionId: s.id, planId: s.planId, amount: "1497.00", currency: "EGP", term: "quarterly", termMonths: 3,
      status: "pending_verification", paymentReference: "REF", proofSubmittedAt,
    }).returning();
    return inv.id;
  }
  async function adminId() {
    const [a] = await db.insert(users).values({ tenantId: null, name: "Root", email: `root-${crypto.randomUUID()}@serveos.com` }).returning();
    return a.id;
  }

  it("sends no 'payment overdue' email and makes no move while proof is pending", async () => {
    const lapsedPaid = await tenantOn("pro", { status: "active", currentPeriodStart: from(-93), currentPeriodEnd: from(-3) });
    const endedTrial = await tenantOn("pro", { status: "trialing", trialEndsAt: from(-1) });
    const longOverdue = await tenantOn("pro", { status: "past_due", currentPeriodStart: from(-110), currentPeriodEnd: from(-20) });
    await pendingInvoice(lapsedPaid, from(-4));
    await pendingInvoice(endedTrial, from(-2));
    await pendingInvoice(longOverdue, from(-15));

    const result = await runSubscriptionLifecycle(NOW);

    expect(result).toMatchObject({ lapsed: 0, trialsEnded: 0, suspended: 0, pausedForVerification: 3 });
    expect((await sub(lapsedPaid)).status).toBe("active");
    expect((await sub(endedTrial)).status).toBe("trialing");
    expect((await sub(longOverdue)).status).toBe("past_due");
    for (const t of [lapsedPaid, endedTrial, longOverdue]) expect(await emails(t)).toHaveLength(0);
    // And none of them has been dropped to Free in the meantime.
    for (const t of [lapsedPaid, endedTrial, longOverdue]) expect(await hasFeature(t, "whatsapp")).toBe(true);
  });

  it("starts a fresh period when the admin confirms", async () => {
    const tenantId = await tenantOn("pro", { status: "past_due", currentPeriodStart: from(-110), currentPeriodEnd: from(-20) });
    const invoiceId = await pendingInvoice(tenantId, from(-15));
    await confirmInvoice(tenantId, invoiceId, await adminId());

    const result = await runSubscriptionLifecycle(NOW);

    expect(result).toMatchObject({ pausedForVerification: 0, suspended: 0, lapsed: 0 });
    expect((await sub(tenantId)).status).toBe("active");
  });

  it("resumes from the admin's rejection: the grace that was left runs from the decision", async () => {
    // Paid until 12 days ago; proof on day 2 of the grace; rejected now, with five days of grace left.
    const tenantId = await tenantOn("pro", { status: "past_due", currentPeriodStart: from(-102), currentPeriodEnd: from(-12) });
    const invoiceId = await pendingInvoice(tenantId, from(-10));
    await rejectInvoice(tenantId, invoiceId, await adminId(), NOW);
    const afterRejection = (await emails(tenantId)).length; // the "could not confirm your payment" email

    expect((await runSubscriptionLifecycle(from(1))).suspended).toBe(0);
    expect(await hasFeature(tenantId, "whatsapp")).toBe(true);

    expect((await runSubscriptionLifecycle(from(5.5))).suspended).toBe(1);
    expect((await sub(tenantId)).status).toBe("suspended");
    expect(await emails(tenantId)).toHaveLength(afterRejection + 1);
  });
});

describe("a paid-for downgrade is applied when the old period ends", () => {
  it("moves the subscription onto the cheaper plan for the period that was paid", async () => {
    const [pro] = await (async () => { await seedDefaultPlans(); return db.select().from(plans).where(eq(plans.key, "pro")).limit(1); })();
    const tenantId = await tenantOn("growth", {
      status: "active", currentPeriodStart: from(-90), currentPeriodEnd: from(-0.5),
      pendingPlanId: pro.id, pendingTermMonths: 3, pendingPeriodEnd: from(89.5),
    });

    const result = await runSubscriptionLifecycle(NOW);

    expect(result).toMatchObject({ planChangesApplied: 1, lapsed: 0 });
    const s = await sub(tenantId);
    expect(s).toMatchObject({ status: "active", planId: pro.id, termMonths: 3, pendingPlanId: null });
    expect(s.currentPeriodStart!.getTime()).toBe(from(-0.5).getTime());
    expect(s.currentPeriodEnd!.getTime()).toBe(from(89.5).getTime());
    expect(await emails(tenantId)).toHaveLength(0);
  });

  it("leaves a downgrade alone while the paid period is still running", async () => {
    const [pro] = await (async () => { await seedDefaultPlans(); return db.select().from(plans).where(eq(plans.key, "pro")).limit(1); })();
    const tenantId = await tenantOn("growth", {
      status: "active", currentPeriodStart: from(-60), currentPeriodEnd: from(30),
      pendingPlanId: pro.id, pendingTermMonths: 3, pendingPeriodEnd: from(120),
    });
    expect((await runSubscriptionLifecycle(NOW)).planChangesApplied).toBe(0);
    expect((await sub(tenantId)).pendingPlanId).toBe(pro.id);
  });
});
