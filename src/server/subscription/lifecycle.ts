import { eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { isFreePrice } from "@/shared/plans";
import { notify, type NotifyEvent } from "@/server/notifications/service";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { plans, subscriptions, type Plan, type Subscription } from "./schema";
import { transition } from "./service";
import { PAST_DUE_GRACE_DAYS } from "./entitled";

export { PAST_DUE_GRACE_DAYS, isSubscriptionEntitled } from "./entitled";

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
function dueReminder(kind: "trial" | "renewal", endsAt: Date, now: Date): { stage: string } | null {
  const daysLeft = (endsAt.getTime() - now.getTime()) / DAY_MS;
  const thresholds = kind === "trial" ? TRIAL_REMINDER_DAYS : RENEWAL_REMINDER_DAYS;
  const hit = [...thresholds].sort((a, b) => a - b).find((d) => daysLeft <= d);
  return hit === undefined ? null : { stage: `${kind}_${hit}d` };
}

/** Sends a reminder once: the stage is recorded on the subscription in the same
 *  transaction that queues the email, so a re-run finds it already sent. */
async function remind(sub: Subscription, stage: string, event: NotifyEvent): Promise<boolean> {
  if (sub.reminderStage === stage) return false;
  await withTenant(sub.tenantId, async (tx) => {
    await tx.update(subscriptions).set({ reminderStage: stage }).where(eq(subscriptions.id, sub.id));
    await notify({ tenantId: sub.tenantId }, event, tx);
    await recordAuditEvent(
      { tenantId: sub.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      { action: "subscription.reminder_sent", entityType: "subscription", entityId: sub.id,
        summary: event.title, metadata: { stage }, actorType: "system" },
      tx,
    );
  });
  return true;
}

async function step(sub: Subscription, plan: Plan, now: Date, result: LifecycleResult): Promise<void> {
  const free = isFreePrice(plan.priceMonthly);

  if (sub.status === "trialing") {
    if (!sub.trialEndsAt) return;
    if (sub.trialEndsAt <= now) {
      if (free) {
        // Nothing to pay for: the trial simply becomes the Free plan.
        await transition(sub.id, "active");
        result.freeTrialsCompleted++;
        return;
      }
      await transition(sub.id, "past_due");
      await notify({ tenantId: sub.tenantId }, billingNotice(
        sub,
        `Your ${plan.name} trial has ended`,
        `Your trial of the ${plan.name} plan ended on ${dateLabel(sub.trialEndsAt)}. Your store is still open and taking orders, now on the Free plan's limits. Subscribe to get ${plan.name} back.`,
        { Plan: plan.name, "Trial ended": dateLabel(sub.trialEndsAt), "Now on": "Free plan limits" },
      ));
      result.trialsEnded++;
      return;
    }
    if (free) return;
    const due = dueReminder("trial", sub.trialEndsAt, now);
    if (due && await remind(sub, due.stage, billingNotice(
      sub,
      `Your ${plan.name} trial ends on ${dateLabel(sub.trialEndsAt)}`,
      `Your trial of the ${plan.name} plan ends on ${dateLabel(sub.trialEndsAt)}. Subscribe before then to keep it; otherwise your store carries on with the Free plan's limits.`,
      { Plan: plan.name, "Trial ends": dateLabel(sub.trialEndsAt) },
    ))) result.reminders++;
    return;
  }

  if (sub.status === "active") {
    if (!sub.currentPeriodEnd || free) return;
    if (sub.currentPeriodEnd <= now) {
      await transition(sub.id, "past_due");
      await notify({ tenantId: sub.tenantId }, billingNotice(
        sub,
        `Your ${plan.name} payment is overdue`,
        `Your ${plan.name} plan ran until ${dateLabel(sub.currentPeriodEnd)} and has not been renewed. You keep ${plan.name} for ${PAST_DUE_GRACE_DAYS} more days; after that your store carries on with the Free plan's limits.`,
        { Plan: plan.name, "Paid until": dateLabel(sub.currentPeriodEnd), "Grace period": `${PAST_DUE_GRACE_DAYS} days` },
      ));
      result.lapsed++;
      return;
    }
    const due = dueReminder("renewal", sub.currentPeriodEnd, now);
    if (due && await remind(sub, due.stage, billingNotice(
      sub,
      `Your ${plan.name} plan is due for renewal on ${dateLabel(sub.currentPeriodEnd)}`,
      `Your ${plan.name} plan is paid until ${dateLabel(sub.currentPeriodEnd)}. Renew before then to keep it without interruption.`,
      { Plan: plan.name, "Paid until": dateLabel(sub.currentPeriodEnd) },
    ))) result.reminders++;
    return;
  }

  if (sub.status === "past_due") {
    const anchor = sub.currentPeriodEnd ?? sub.trialEndsAt;
    if (!anchor) return;
    if (anchor.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS > now.getTime()) return;
    await transition(sub.id, "suspended");
    await notify({ tenantId: sub.tenantId }, billingNotice(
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
 * Idempotent, so a duplicate or late run is harmless. One subscription failing
 * is counted and skipped, never allowed to stop the rest.
 */
export async function runSubscriptionLifecycle(now: Date = new Date()): Promise<LifecycleResult> {
  const result: LifecycleResult = { reminders: 0, trialsEnded: 0, freeTrialsCompleted: 0, lapsed: 0, suspended: 0, errors: 0 };
  const rows = await db
    .select({ sub: subscriptions, plan: plans })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(inArray(subscriptions.status, ["trialing", "active", "past_due"]));

  for (const { sub, plan } of rows) {
    try {
      await step(sub, plan, now, result);
    } catch (err) {
      result.errors++;
      console.error(`[billing] lifecycle step failed for subscription ${sub.id}`, err);
    }
  }
  return result;
}
