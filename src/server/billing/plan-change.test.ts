import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notifications, notificationOutbox } from "@/server/notifications/schema";
import { registerTenant } from "@/server/onboarding/service";
import { plans, subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { PlanChangeScheduledError } from "@/server/subscription/errors";
import { getEffectivePlan } from "@/server/entitlements";
import { PaymentAlreadyResolvedError } from "@/server/payments/offline";
import { addTermMonths } from "@/shared/billing-terms";
import { invoices } from "./schema";
import {
  quotePlanChange, createPlanInvoice, cancelInvoice, submitInvoiceProof, confirmInvoice, rejectInvoice, listInvoicesForTenant,
} from "./service";
import { ManualBillingProvider } from "./manual-provider";
import type { BillingProvider } from "./provider";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const from = (days: number) => new Date(NOW.getTime() + days * DAY);
let n = 0;

async function tenant() {
  await seedDefaultPlans();
  const i = n++;
  const { tenantId, ownerUserId } = await registerTenant({
    restaurantName: `Change ${i}`, slug: `change-${i}`, country: "EG", ownerName: "O", email: `o${i}@change.test`, password: "x", vertical: "restaurant",
  });
  return { tenantId, ownerUserId };
}
const planId = async (key: string) => (await db.select().from(plans).where(eq(plans.key, key)).limit(1))[0].id;
const sub = async (tenantId: string) => (await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1))[0];
async function admin() {
  const [a] = await db.insert(users).values({ tenantId: null, name: "Root", email: `root-${crypto.randomUUID()}@serveos.com` }).returning();
  return a.id;
}
const events = (tenantId: string, action: string) => withTenant(tenantId, (tx) =>
  tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));

/**
 * A tenant that paid for `planKey` quarterly `daysAgo` days ago, on a period of
 * exactly `periodDays` — written as history, so "half the period is left" is an
 * exact fraction rather than whatever the calendar makes of three months.
 */
async function paidUp(planKey: string, amount: string, daysAgo: number, periodDays: number) {
  const t = await tenant();
  const s = await sub(t.tenantId);
  const start = from(-daysAgo);
  const end = from(periodDays - daysAgo);
  await db.update(subscriptions)
    .set({ planId: await planId(planKey), status: "active", termMonths: 3, currentPeriodStart: start, currentPeriodEnd: end })
    .where(eq(subscriptions.id, s.id));
  await db.insert(invoices).values({
    tenantId: t.tenantId, subscriptionId: s.id, planId: await planId(planKey), amount, currency: "EGP",
    term: "quarterly", termMonths: 3, status: "paid", paidAt: start, periodStart: start, periodEnd: end,
  });
  return { ...t, periodEnd: end };
}

describe("upgrading mid-term credits the unused paid time", () => {
  it("quotes the new term less the unused share of the current period, pro rata", async () => {
    const { tenantId } = await paidUp("pro", "1497.00", 45, 90); // half of 1497 is unused
    const quote = await quotePlanChange(tenantId, await planId("growth"), "quarterly", NOW);
    expect(quote).toMatchObject({ kind: "upgrade", currency: "EGP", gross: "2097.00", credit: "748.50", amount: "1348.50" });
    expect(quote.startsAt.getTime()).toBe(NOW.getTime());
  });

  it("raises the invoice at the quoted figure and records the credit on it", async () => {
    const { tenantId } = await paidUp("pro", "1497.00", 30, 90); // two thirds unused: 998.00
    const inv = await createPlanInvoice(tenantId, await planId("growth"), { term: "annual", now: NOW });
    expect(inv).toMatchObject({ amount: "5712.00", credit: "998.00", status: "open" }); // 6710 − 998
  });

  it("rounds the credit down, never up", async () => {
    const { tenantId } = await paidUp("pro", "1000.00", 1, 3); // two thirds of 1000.00 = 666.666…
    expect((await quotePlanChange(tenantId, await planId("growth"), "quarterly", NOW)).credit).toBe("666.66");
  });

  it("gives no credit for a period that was granted rather than paid for", async () => {
    const { tenantId } = await tenant();
    await db.update(subscriptions)
      .set({ planId: await planId("pro"), status: "active", currentPeriodStart: from(-10), currentPeriodEnd: from(20) })
      .where(eq(subscriptions.tenantId, tenantId));
    expect(await quotePlanChange(tenantId, await planId("growth"), "quarterly", NOW))
      .toMatchObject({ kind: "upgrade", credit: "0.00", amount: "2097.00" });
  });

  it("never takes the invoice below zero, and settles an upgrade the credit covers in full", async () => {
    const { tenantId } = await paidUp("pro", "4790.00", 0, 365); // an annual plan, just paid
    const inv = await createPlanInvoice(tenantId, await planId("growth"), { term: "quarterly", now: NOW });

    expect(inv).toMatchObject({ amount: "0.00", credit: "2097.00", status: "paid", method: "credit" });
    const s = await sub(tenantId);
    expect(s).toMatchObject({ status: "active", planId: await planId("growth"), termMonths: 3 });
  });

  it("moves the tenant onto the new plan from the day the upgrade is confirmed", async () => {
    const { tenantId } = await paidUp("pro", "1497.00", 45, 90);
    const inv = await createPlanInvoice(tenantId, await planId("growth"), { term: "quarterly", now: NOW });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    const paid = await confirmInvoice(tenantId, inv.id, await admin());

    const s = await sub(tenantId);
    expect(s.planId).toBe(await planId("growth"));
    expect(s.currentPeriodEnd!.getTime()).toBe(addTermMonths(s.currentPeriodStart!, 3).getTime());
    expect(paid.periodStart!.getTime()).toBe(s.currentPeriodStart!.getTime());
    // The Starter invoice stops covering where Growth starts.
    const all = await listInvoicesForTenant(tenantId);
    const old = all.find((i) => i.id !== inv.id)!;
    expect(old.periodEnd!.getTime()).toBe(paid.periodStart!.getTime());
  });
});

describe("downgrading takes effect at the end of the paid period", () => {
  it("quotes the cheaper plan in full, starting when the current period ends", async () => {
    const { tenantId, periodEnd } = await paidUp("growth", "2097.00", 50, 90);
    const quote = await quotePlanChange(tenantId, await planId("pro"), "quarterly", NOW);
    expect(quote).toMatchObject({ kind: "downgrade", gross: "1497.00", credit: "0.00", amount: "1497.00" });
    expect(quote.startsAt.getTime()).toBe(periodEnd.getTime());
  });

  it("keeps the tenant on the plan it paid for and schedules the cheaper one, with no refund", async () => {
    const { tenantId, periodEnd } = await paidUp("growth", "2097.00", 50, 90);
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly", now: NOW });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    const paid = await confirmInvoice(tenantId, inv.id, await admin());

    const s = await sub(tenantId);
    expect(s).toMatchObject({ status: "active", planId: await planId("growth"), pendingPlanId: await planId("pro"), pendingTermMonths: 3 });
    expect(s.currentPeriodEnd!.getTime()).toBe(periodEnd.getTime());
    expect((await getEffectivePlan(tenantId)).plan.key).toBe("growth");
    // The payment bought the three months AFTER the current period.
    expect(paid.periodStart!.getTime()).toBe(periodEnd.getTime());
    expect(paid.periodEnd!.getTime()).toBe(s.pendingPeriodEnd!.getTime());
    // The Growth invoice is untouched: nothing refunded, nothing cut short.
    const old = (await listInvoicesForTenant(tenantId)).find((i) => i.id !== inv.id)!;
    expect(old.periodEnd!.getTime()).toBe(periodEnd.getTime());
    expect(await events(tenantId, "subscription.downgrade_scheduled")).toHaveLength(1);
  });

  it("allows only an upgrade while a downgrade is waiting", async () => {
    const { tenantId } = await paidUp("growth", "2097.00", 50, 90);
    await db.update(subscriptions)
      .set({ pendingPlanId: await planId("pro"), pendingTermMonths: 3, pendingPeriodEnd: from(130) })
      .where(eq(subscriptions.tenantId, tenantId));

    await expect(quotePlanChange(tenantId, await planId("pro"), "quarterly", NOW)).rejects.toBeInstanceOf(PlanChangeScheduledError);
    await expect(quotePlanChange(tenantId, await planId("growth"), "quarterly", NOW)).rejects.toBeInstanceOf(PlanChangeScheduledError);
    expect((await quotePlanChange(tenantId, await planId("enterprise"), "quarterly", NOW)).kind).toBe("upgrade");
  });
});

describe("a merchant can withdraw an invoice it has not paid", () => {
  it("voids an open invoice so a different plan or term can be chosen", async () => {
    const { tenantId, ownerUserId } = await tenant();
    const wrong = await createPlanInvoice(tenantId, await planId("pro"), { term: "annual" });

    const canceled = await cancelInvoice(tenantId, wrong.id, { actorUserId: ownerUserId, actorType: "user", fingerprint: emptyFingerprint() });

    expect(canceled.status).toBe("void");
    const right = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    expect(right.status).toBe("open");
    const [event] = await events(tenantId, "billing.invoice_canceled");
    expect(event.actorUserId).toBe(ownerUserId);
  });

  it("cannot withdraw an invoice once proof has been submitted, or someone else's", async () => {
    const { tenantId } = await tenant();
    const other = await tenant();
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await expect(cancelInvoice(other.tenantId, inv.id)).rejects.toBeInstanceOf(PaymentAlreadyResolvedError);
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    await expect(cancelInvoice(tenantId, inv.id)).rejects.toBeInstanceOf(PaymentAlreadyResolvedError);
  });
});

describe("paying an invoice is one transaction through the BillingProvider", () => {
  it("settles through the provider it is given", async () => {
    const { tenantId } = await tenant();
    const manual = new ManualBillingProvider();
    const calls: unknown[][] = [];
    const spy: BillingProvider = {
      name: "spy",
      createInvoice: (input) => manual.createInvoice(input),
      settleInvoice: (...args) => { calls.push(args); return manual.settleInvoice(...args); },
    };
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    const adminId = await admin();

    await confirmInvoice(tenantId, inv.id, adminId, { provider: spy });

    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 3)).toEqual([inv.id, "manual", adminId]);
    expect(calls[0][3]).toBeDefined(); // the caller's transaction
  });

  it("leaves the invoice unpaid when activation fails after the provider has marked it", async () => {
    const { tenantId } = await tenant();
    const manual = new ManualBillingProvider();
    const failing: BillingProvider = {
      name: "failing",
      createInvoice: (input) => manual.createInvoice(input),
      // Marks the invoice paid on the transaction, then the step after it fails.
      settleInvoice: async (...args) => { await manual.settleInvoice(...args); throw new Error("provider fell over"); },
    };
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });

    await expect(confirmInvoice(tenantId, inv.id, await admin(), { provider: failing })).rejects.toThrow("provider fell over");

    const [row] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    expect(row.status).toBe("pending_verification");
    expect((await sub(tenantId)).status).toBe("trialing");
  });
});

describe("billing leaves an audit trail", () => {
  it("records proof, confirmation and activation, the last two as the admin who decided", async () => {
    const { tenantId, ownerUserId } = await tenant();
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null },
      { actorUserId: ownerUserId, actorType: "user", fingerprint: emptyFingerprint() });
    const adminId = await admin();
    await confirmInvoice(tenantId, inv.id, adminId);

    const [proof] = await events(tenantId, "billing.invoice_proof_submitted");
    expect(proof).toMatchObject({ entityId: inv.id, actorUserId: ownerUserId });
    const [paid] = await events(tenantId, "billing.invoice_paid");
    expect(paid).toMatchObject({ entityId: inv.id, actorUserId: adminId, actorType: "user" });
    expect(paid.metadata).toMatchObject({ method: "manual", roleKey: "platform_admin" });
    const [activated] = await events(tenantId, "subscription.activated");
    expect(activated.actorUserId).toBe(adminId);
  });

  it("records a rejection as the admin who rejected", async () => {
    const { tenantId } = await tenant();
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    const adminId = await admin();
    await rejectInvoice(tenantId, inv.id, adminId);
    const [rejected] = await events(tenantId, "billing.invoice_rejected");
    expect(rejected).toMatchObject({ entityId: inv.id, actorUserId: adminId });
  });
});

describe("rejecting a payment proof resumes the overdue clock from the decision", () => {
  it("stamps when proof was submitted", async () => {
    const { tenantId } = await tenant();
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    const pending = await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    expect(Math.abs(pending.proofSubmittedAt!.getTime() - Date.now())).toBeLessThan(5000);
  });

  it("hands back the grace that was left when the proof went in, and tells the owner", async () => {
    // Paid until 12 days ago; proof submitted on day 2 of the 7-day grace; rejected today.
    const { tenantId } = await paidUp("pro", "1497.00", 102, 90);
    const inv = await createPlanInvoice(tenantId, await planId("pro"), { term: "quarterly" });
    await submitInvoiceProof(tenantId, inv.id, { reference: "REF", screenshotUrl: null });
    await db.update(invoices).set({ proofSubmittedAt: from(-10) }).where(eq(invoices.id, inv.id));
    expect((await getEffectivePlan(tenantId)).paymentPending).toBe(true);

    await rejectInvoice(tenantId, inv.id, await admin(), NOW);

    // Five days of grace were left then; five are left now.
    const s = await sub(tenantId);
    expect(s.dunningAnchorAt!.getTime()).toBe(from(-2).getTime());
    expect((await getEffectivePlan(tenantId, from(4.9))).plan.key).toBe("pro");
    expect((await getEffectivePlan(tenantId, from(5.1))).plan.key).toBe("basic");

    const feed = await withTenant(tenantId, (tx) => tx.select().from(notifications));
    expect(feed.map((f) => f.title)).toContain("We could not confirm your payment");
    const mail = await withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
    expect(String(mail.at(-1)!.payload.Details)).toMatch(/kept until/);
  });
});
