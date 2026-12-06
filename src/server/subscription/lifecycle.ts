import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { isFreePrice } from "@/shared/plans";
import { notify, type NotifyEvent } from "@/server/notifications/service";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { invoices } from "@/server/billing/schema";
import { plans, subscriptions, subscriptionNotices, type Subscription } from "./schema";
import { applyPendingPlanInTx, transition } from "./service";
import { PAST_DUE_GRACE_DAYS, lapsesAt, overdueAnchor, pendingPlanIsDue } from "./entitled";

export { PAST_DUE_GRACE_DAYS, isSubscriptionEntitled } from "./entitled";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days before the end at which the owner is reminded. */
export const TRIAL_REMINDER_DAYS = [3, 1] as const;
export const RENEWAL_REMINDER_DAYS = [7, 1] as const;

export type LifecycleResult = {
  reminders: number;
  trialsEnded: number;
  freeTrialsCompleted: number;
  lapsed: number;
  suspended: number;
  planChangesApplied: number;
  /** Subscriptions left alone because a payment proof is awaiting verification. */
  pausedForVerification: number;
  errors: number;
};

const dateLabel = (d: Date) => d.toISOString().slice(0, 10);

function billingNotice(sub: Subscription, title: string, body: string, details: Record<string, string>): NotifyEvent {
  return {
    type: "system_alert",
    severity: "warning",
    title,
    body,
    entityType: "subscription",
    entityId: sub.id,
    targets: [{ role: "owner" }],
    channels: ["in_app", "email"],
    emailTemplate: "billing_notice",
    // The outbox renders an email from its payload, not from `body`.
    emailPayload: { ...details, Details: body, "What to do": "Open Settings → Billing in your dashboard to choose a plan and pay." },
  };
}

/** The reminder due now, if any: the nearest threshold the end date is inside. */
function dueReminder(kind: "trial" | "renewal", endsAt: Date, now: Date): string | null {
  const daysLeft = (endsAt.getTime() - now.getTime()) / DAY_MS;
  const thresholds = kind === "trial" ? TRIAL_REMINDER_DAYS : RENEWAL_REMINDER_DAYS;
  const hit = [...thresholds].sort((a, b) => a - b).find((d) => daysLeft <= d);
  return hit === undefined ? null : `${kind}_${hit}d`;
}

/**
 * Tells the owner something ONCE per (subscription, kind, period).
 *
 * The ledger row is the idempotency key and is inserted on the caller's
 * transaction, together with the outbox email and whatever status change the
 * notice announces. So two runs cannot both send (the second finds the row, or
 * waits on the unique index and then finds it), and a failure cannot lose an
 * email behind a status change that already committed: they commit together or
 * not at all. Returns false when the notice had already been sent.
 */
async function sendNoticeOnce(tx: Tx, sub: Subscription, kind: string, period: Date, event: NotifyEvent): Promise<boolean> {
  const claimed = await tx.insert(subscriptionNotices)
    .values({ tenantId: sub.tenantId, subscriptionId: sub.id, kind, periodKey: period.toISOString() })
    .onConflictDoNothing({ target: [subscriptionNotices.subscriptionId, subscriptionNotices.kind, subscriptionNotices.periodKey] })
    .returning({ id: subscriptionNotices.id });
  if (claimed.length === 0) return false;
  await notify({ tenantId: sub.tenantId }, event, tx);
  await recordAuditEvent(
    { tenantId: sub.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    { action: "subscription.notice_sent", entityType: "subscription", entityId: sub.id,
      summary: event.title, metadata: { kind, period: period.toISOString() }, actorType: "system" },
    tx,
  );
  return true;
}

/** Whether the tenant has a payment proof awaiting an admin's decision. */
async function hasPendingVerification(tx: Tx, tenantId: string): Promise<boolean> {
  const [row] = await tx.select({ id: invoices.id }).from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.status, "pending_verification"))).limit(1);
  return Boolean(row);
}

/**
 * One subscription's turn, entirely inside one transaction with the row locked:
 * the decision is made on what the row says NOW, not on what the listing query
 * saw, so a concurrent run that got there first leaves nothing to do.
 */
async function step(tx: Tx, subscriptionId: string, now: Date, result: LifecycleResult): Promise<void> {
  const [locked] = await tx.select({ sub: subscriptions, plan: plans })
    .from(subscriptions).innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.id, subscriptionId)).limit(1).for("update", { of: subscriptions });
  if (!locked) return;
  let { sub, plan } = locked;

  // A paid-for downgrade whose date has come.
  if (pendingPlanIsDue(sub, now)) {
    const applied = await applyPendingPlanInTx(tx, sub.id);
    if (applied) {
      sub = applied;
      [plan] = await tx.select().from(plans).where(eq(plans.id, sub.planId)).limit(1);
      result.planChangesApplied++;
    }
  }

  const free = isFreePrice(plan.priceMonthly);

  if (sub.status === "trialing" && free) {
    if (sub.trialEndsAt && sub.trialEndsAt <= now) {
      // Nothing to pay for: the trial simply becomes the Free plan.
      await transition(sub.id, "active", undefined, tx);
      result.freeTrialsCompleted++;
    }
    return;
  }
  if (free) return;

  // A PAYMENT AWAITING VERIFICATION PAUSES THE WHOLE OVERDUE PATH: no reminder,
  // no "no payment received", no move to past_due or suspended. The admin's
  // decision resumes it — confirmation starts a new period, rejection moves the
  // dunning anchor (billing.rejectInvoice) and the next run carries on from it.
  if (await hasPendingVerification(tx, sub.tenantId)) {
    result.pausedForVerification++;
    return;
  }

  if (sub.status === "trialing") {
    const endsAt = overdueAnchor(sub);
    if (!endsAt) return;
    if (endsAt <= now) {
      await transition(sub.id, "past_due", undefined, tx);
      await sendNoticeOnce(tx, sub, "trial_ended", endsAt, billingNotice(
        sub,
        `Your ${plan.name} trial has ended`,
        `Your trial of the ${plan.name} plan ended on ${dateLabel(endsAt)}. Your store is still open and taking orders, now on the Free plan's limits. Subscribe to get ${plan.name} back.`,
        { Plan: plan.name, "Trial ended": dateLabel(endsAt), "Now on": "Free plan limits" },
      ));
      result.trialsEnded++;
      return;
    }
    const stage = dueReminder("trial", endsAt, now);
    if (stage && await sendNoticeOnce(tx, sub, stage, endsAt, billingNotice(
      sub,
      `Your ${plan.name} trial ends on ${dateLabel(endsAt)}`,
      `Your trial of the ${plan.name} plan ends on ${dateLabel(endsAt)}. Subscribe before then to keep it; otherwise your store carries on with the Free plan's limits.`,
      { Plan: plan.name, "Trial ends": dateLabel(endsAt) },
    ))) result.reminders++;
    return;
  }

  if (sub.status === "active") {
    const periodEnd = sub.currentPeriodEnd;
    if (!periodEnd) return;
    if (periodEnd > now) {
      const stage = dueReminder("renewal", periodEnd, now);
      if (stage && await sendNoticeOnce(tx, sub, stage, periodEnd, billingNotice(
        sub,
        `Your ${plan.name} plan is due for renewal on ${dateLabel(periodEnd)}`,
        `Your ${plan.name} plan is paid until ${dateLabel(periodEnd)}. Renew before then to keep it without interruption.`,
        { Plan: plan.name, "Paid until": dateLabel(periodEnd) },
      ))) result.reminders++;
      return;
    }
    sub = await transition(sub.id, "past_due", undefined, tx);
    result.lapsed++;
    const keptUntil = lapsesAt(sub)!;
    // Still inside the grace period: say until when. If the job is so late that
    // the grace is already over, the only true thing left to say is "paused",
    // and the past_due branch below says it.
    if (keptUntil > now) {
      await sendNoticeOnce(tx, sub, "payment_overdue", periodEnd, billingNotice(
        sub,
        `Your ${plan.name} payment is overdue`,
        `Your ${plan.name} plan ran until ${dateLabel(periodEnd)} and has not been renewed. You keep ${plan.name} until ${dateLabel(keptUntil)}; after that your store carries on with the Free plan's limits.`,
        { Plan: plan.name, "Paid until": dateLabel(periodEnd), "Plan kept until": dateLabel(keptUntil) },
      ));
      return;
    }
  }

  if (sub.status === "past_due") {
    const anchor = overdueAnchor(sub);
    if (!anchor) return;
    if (anchor.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS > now.getTime()) return;
    await transition(sub.id, "suspended", undefined, tx);
    await sendNoticeOnce(tx, sub, "suspended", sub.currentPeriodEnd ?? sub.trialEndsAt ?? anchor, billingNotice(
      sub,
      `Your ${plan.name} plan is paused`,
      `No payment has been received for the ${plan.name} plan, so it is paused. Your store is still open and taking orders on the Free plan's limits. Pay at any time to get ${plan.name} back.`,
      { Plan: plan.name, "Now on": "Free plan limits" },
    ));
    result.suspended++;
  }
}

/**
 * The daily subscription job (GET /api/billing/worker).
 *
 * It does two things only: tells the owner what is about to happen, and moves
 * `status` to match what the dates already say — always through `transition()`,
 * so every automatic move is checked against the state machine and audited as a
 * `system` actor. It does NOT decide what a tenant may use: that is
 * `isSubscriptionEntitled`, evaluated at read time.
 *
 * IDEMPOTENT PER (subscription, notice kind, period). Each subscription is
 * handled in one transaction that locks its row and holds the status change,
 * the notice ledger row and the outbox email together (see sendNoticeOnce), so
 * a duplicate, late or concurrent run can neither send twice nor lose an email.
 * One subscription failing rolls back only itself, is counted in `errors` — the
 * route answers non-200 so the schedule shows it — and never stops the rest.
 */
export async function runSubscriptionLifecycle(now: Date = new Date()): Promise<LifecycleResult> {
  const result: LifecycleResult = {
    reminders: 0, trialsEnded: 0, freeTrialsCompleted: 0, lapsed: 0, suspended: 0,
    planChangesApplied: 0, pausedForVerification: 0, errors: 0,
  };
  const rows = await db
    .select({ id: subscriptions.id, tenantId: subscriptions.tenantId })
    .from(subscriptions)
    .where(inArray(subscriptions.status, ["trialing", "active", "past_due"]));

  for (const row of rows) {
    // Counted on a scratch copy and merged only on commit, so a rolled-back
    // step does not report work it did not keep.
    const scratch = { ...result };
    try {
      await withTenant(row.tenantId, (tx) => step(tx, row.id, now, scratch));
      Object.assign(result, scratch);
    } catch (err) {
      result.errors++;
      console.error(`[billing] lifecycle step failed for subscription ${row.id}`, err);
    }
  }
  return result;
}
