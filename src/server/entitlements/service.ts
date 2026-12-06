import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { startOfMonthInTimeZone } from "@/lib/datetime";
import { tenants } from "@/server/tenancy/schema";
import { invoices } from "@/server/billing/schema";
import { plans, subscriptions, usageCounters } from "@/server/subscription/schema";
import { isSubscriptionEntitled, pendingPlanIsDue } from "@/server/subscription/entitled";
import type { Plan, PlanLimits, PlanFeatures, Subscription } from "@/server/subscription/schema";
import { notify } from "@/server/notifications/service";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { QuotaExceededError, FeatureNotAvailableError } from "./errors";

export type EffectivePlan = {
  /** The plan whose limits and features apply right now. */
  plan: Plan;
  /** The plan the subscription is on — different from `plan` only when lapsed. */
  subscribedPlan: Plan;
  subscription: Subscription;
  /** True when the subscription no longer carries its plan (unpaid trial ended,
   *  grace period over, suspended, canceled) and the Free plan applies instead. */
  lapsed: boolean;
  /** True when the plan is being held only because a payment proof is awaiting
   *  verification (see isSubscriptionEntitled). */
  paymentPending: boolean;
  /** The tenant's IANA time zone — what "this month" means for usage. */
  timeZone: string;
};

/**
 * The plan a tenant is ENTITLED to, which is not always the plan it is
 * subscribed to: once a subscription stops being paid for it falls back to the
 * Free plan's limits and features (never to nothing — an expired tenant's
 * storefront stays open). The rule itself is `isSubscriptionEntitled`; every
 * quota, feature and usage check in this module goes through here, which is
 * what makes "plan checks only through entitlements" enforce expiry everywhere
 * at once.
 */
export async function getEffectivePlan(tenantId: string, now: Date = new Date()): Promise<EffectivePlan> {
  const [row] = await db
    .select({ plan: plans, subscription: subscriptions, timeZone: tenants.timezone })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .innerJoin(tenants, eq(tenants.id, subscriptions.tenantId))
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  if (!row) throw new Error(`No plan for tenant ${tenantId}`);
  let { plan, subscription } = row;

  // A paid-for downgrade whose date has come but which the daily job has not
  // applied yet: read it as applied, so the old plan ends on the day it was
  // paid until rather than whenever the job next runs.
  if (pendingPlanIsDue(subscription, now)) {
    const [pending] = await db.select().from(plans).where(eq(plans.id, subscription.pendingPlanId!)).limit(1);
    if (pending) {
      plan = pending;
      subscription = {
        ...subscription, planId: pending.id, termMonths: subscription.pendingTermMonths ?? 1,
        currentPeriodStart: subscription.currentPeriodEnd, currentPeriodEnd: subscription.pendingPeriodEnd,
        pendingPlanId: null, pendingTermMonths: null, pendingPeriodEnd: null,
      };
    }
  }

  const base = { subscribedPlan: plan, subscription, timeZone: row.timeZone };
  if (isSubscriptionEntitled(subscription, now)) return { ...base, plan, lapsed: false, paymentPending: false };
  // Past its date. The one thing that still holds the plan is a payment proof
  // submitted in time and not yet decided — looked up only here, off the hot path.
  const pendingProofAt = await pendingProofSubmittedAt(tenantId);
  if (isSubscriptionEntitled(subscription, now, pendingProofAt)) return { ...base, plan, lapsed: false, paymentPending: true };
  const free = await freePlan();
  // No free plan to fall back to (a deployment that never seeded one): keep the
  // subscribed plan rather than leave the tenant with no plan at all.
  if (!free) return { ...base, plan, lapsed: false, paymentPending: false };
  return { ...base, plan: free, lapsed: free.id !== plan.id, paymentPending: false };
}

/** When the tenant submitted proof for an invoice still awaiting verification. */
async function pendingProofSubmittedAt(tenantId: string): Promise<Date | null> {
  const [inv] = await db
    .select({ proofSubmittedAt: invoices.proofSubmittedAt, createdAt: invoices.createdAt })
    .from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.status, "pending_verification")))
    .limit(1);
  return inv ? inv.proofSubmittedAt ?? inv.createdAt : null;
}

/** The fallback plan: the one that costs nothing (see @/shared/plans). */
async function freePlan(): Promise<Plan | null> {
  const all = await db.select().from(plans);
  return all.find((p) => Number(p.priceMonthly) === 0 && p.key === "basic")
    ?? all.find((p) => Number(p.priceMonthly) === 0)
    ?? null;
}

/** Throws QuotaExceededError if adding one more would exceed the plan limit. */
export async function checkQuota(tenantId: string, resource: keyof PlanLimits, currentCount: number): Promise<void> {
  const { plan } = await getEffectivePlan(tenantId);
  const limit = plan.limits[resource];
  if (currentCount >= limit) throw new QuotaExceededError(resource, limit, currentCount);
}

export async function hasFeature(tenantId: string, feature: keyof PlanFeatures): Promise<boolean> {
  const { plan } = await getEffectivePlan(tenantId);
  return Boolean(plan.features[feature]);
}

export async function requireFeature(tenantId: string, feature: keyof PlanFeatures): Promise<void> {
  if (!(await hasFeature(tenantId, feature))) throw new FeatureNotAvailableError(feature);
}

export type UsageMetric = "orders" | "messages";

const METRIC_LIMIT: Record<UsageMetric, keyof PlanLimits> = {
  orders: "orders_per_month",
  messages: "messages_per_month",
};

/** How far past a monthly cap a tenant may run before the cap bites, in percent.
 *  Whole percentages on purpose: 200 × 1.1 is 220.00000000000003 in floating
 *  point, which would round the grace band up to 221. */
export const USAGE_GRACE_PERCENT = 10;
/** The share of the cap, in percent, at which the merchant is first warned. */
export const USAGE_WARNING_PERCENT = 80;

export type UsageState = "ok" | "warning" | "grace" | "exceeded";
export type Usage = { metric: UsageMetric; used: number; limit: number; graceLimit: number; state: UsageState };

/** The usage period a moment falls in: the tenant's calendar month, keyed by
 *  the instant it began where the tenant is (see startOfMonthInTimeZone). */
export function usagePeriodStart(timeZone: string, now: Date = new Date()): Date {
  return startOfMonthInTimeZone(now, timeZone);
}

function usageState(used: number, limit: number, graceLimit: number): UsageState {
  if (used >= graceLimit) return "exceeded";
  if (used >= limit) return "grace";
  if (limit > 0 && used >= Math.ceil((limit * USAGE_WARNING_PERCENT) / 100)) return "warning";
  return "ok";
}

function usageFor(metric: UsageMetric, plan: Plan, used: number): Usage {
  const limit = plan.limits[METRIC_LIMIT[metric]];
  const graceLimit = limit + Math.ceil((limit * USAGE_GRACE_PERCENT) / 100);
  return { metric, used, limit, graceLimit, state: usageState(used, limit, graceLimit) };
}

/** Where a tenant stands against a monthly cap, including its grace band. */
export async function getUsage(tenantId: string, metric: UsageMetric): Promise<Usage> {
  const { plan, timeZone } = await getEffectivePlan(tenantId);
  const [row] = await db
    .select({ count: usageCounters.count })
    .from(usageCounters)
    .where(and(
      eq(usageCounters.tenantId, tenantId),
      eq(usageCounters.metric, metric),
      eq(usageCounters.periodStart, usagePeriodStart(timeZone)),
    ))
    .limit(1);
  return usageFor(metric, plan, row?.count ?? 0);
}

/**
 * Throws QuotaExceededError once usage is past the cap AND its grace band.
 *
 * Call it on the MERCHANT's side of the business only. It is deliberately not
 * called when an order is placed: a shopper's order is never refused because of
 * the merchant's plan (see ordering/service.ts). For `orders` the callers are
 * the merchant's own growth actions — adding products and branches.
 */
export async function checkUsage(tenantId: string, metric: UsageMetric): Promise<void> {
  const usage = await getUsage(tenantId, metric);
  if (usage.state === "exceeded") throw new QuotaExceededError(metric, usage.limit, usage.used);
}

type CounterRow = { id: string; count: number; alertLevel: number };

/** One atomic upsert on the (tenant, metric, month) unique index: concurrent
 *  increments queue on the row and every one of them is counted. */
async function bumpCounter(tenantId: string, metric: UsageMetric, timeZone: string, by: number): Promise<CounterRow> {
  const [row] = await db
    .insert(usageCounters)
    .values({ tenantId, metric, periodStart: usagePeriodStart(timeZone), count: by })
    .onConflictDoUpdate({
      target: [usageCounters.tenantId, usageCounters.metric, usageCounters.periodStart],
      set: { count: sql`${usageCounters.count} + ${by}` },
    })
    .returning({ id: usageCounters.id, count: usageCounters.count, alertLevel: usageCounters.alertLevel });
  return row;
}

/**
 * Increments the usage counter for the tenant's current month. usage_counters
 * is a control table (not RLS-backed), so this uses the plain db client.
 *
 * No audit event of its own, by design (allowlisted in audit/coverage.ts): it
 * meters something that is already audited — the order (`order.placed`) or the
 * WhatsApp message — and one audit row per count would double the chain's size
 * to restate it. The usage ALERT, which is a decision the merchant acts on, is
 * audited in meterUsage.
 */
export async function incrementUsage(tenantId: string, metric: UsageMetric, by = 1): Promise<void> {
  const [t] = await db.select({ timeZone: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!t) throw new Error(`Unknown tenant ${tenantId}`);
  await bumpCounter(tenantId, metric, t.timeZone, by);
}

const ALERT_LEVEL: Record<UsageState, number> = { ok: 0, warning: 1, grace: 2, exceeded: 3 };
const METRIC_NOUN: Record<UsageMetric, string> = { orders: "orders", messages: "WhatsApp messages" };

function usageAlert(usage: Usage): { title: string; body: string; severity: "warning" | "critical" } {
  const noun = METRIC_NOUN[usage.metric];
  const consequence = usage.metric === "orders"
    ? "you won't be able to add products or branches until next month or until you upgrade. Customers can keep ordering."
    : "order-status messages stop and new WhatsApp chats get a link to your online store instead of the ordering bot.";
  if (usage.state === "exceeded") {
    return {
      severity: "critical",
      title: `You've used all of this month's ${noun}, including the extra allowance`,
      body: `${usage.used} of ${usage.limit} ${noun} used. From now on ${consequence} Upgrade in Settings → Billing.`,
    };
  }
  if (usage.state === "grace") {
    return {
      severity: "warning",
      title: `You've reached this month's ${noun} limit`,
      body: `${usage.used} of ${usage.limit} ${noun} used. You have a ${USAGE_GRACE_PERCENT}% extra allowance (up to ${usage.graceLimit}); past that, ${consequence} Upgrade in Settings → Billing.`,
    };
  }
  return {
    severity: "warning",
    title: `You've used ${USAGE_WARNING_PERCENT}% of this month's ${noun}`,
    body: `${usage.used} of ${usage.limit} ${noun} used. Upgrade in Settings → Billing before you reach the limit.`,
  };
}

/**
 * Counts one unit of usage and, the first time usage reaches a new level this
 * month (80%, the cap, the end of the grace band), tells the owner — in-app and
 * by email. Never throws for plan reasons: metering is not enforcement.
 *
 * AT MOST ONCE PER LEVEL PER MONTH, under any concurrency. The level is CLAIMED
 * with a conditional update (`alert_level < level`) in the same transaction
 * that queues the notification: of two orders that cross a threshold together,
 * one wins the row and the other's update matches nothing; and if queueing the
 * notification fails, the claim rolls back with it instead of being lost.
 */
export async function meterUsage(tenantId: string, metric: UsageMetric): Promise<Usage> {
  const { plan, timeZone } = await getEffectivePlan(tenantId);
  const counter = await bumpCounter(tenantId, metric, timeZone, 1);
  const usage = usageFor(metric, plan, counter.count);
  const level = ALERT_LEVEL[usage.state];
  if (level <= counter.alertLevel) return usage;

  await withTenant(tenantId, async (tx) => {
    const claimed = await tx.update(usageCounters)
      .set({ alertLevel: level })
      .where(and(eq(usageCounters.id, counter.id), lt(usageCounters.alertLevel, level)))
      .returning({ id: usageCounters.id });
    if (claimed.length === 0) return;
    const alert = usageAlert(usage);
    await notify({ tenantId }, {
      type: "system_alert",
      severity: alert.severity,
      title: alert.title,
      body: alert.body,
      entityType: "usage",
      entityId: metric,
      targets: [{ role: "owner" }],
      channels: ["in_app", "email"],
      emailTemplate: "usage_alert",
      emailPayload: { Used: String(usage.used), "Plan limit": String(usage.limit), "Extra allowance up to": String(usage.graceLimit), Details: alert.body },
    }, tx);
    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      { action: "usage.alert_raised", entityType: "usage", entityId: metric,
        summary: alert.title, metadata: { metric, state: usage.state, used: usage.used, limit: usage.limit, graceLimit: usage.graceLimit },
        actorType: "system" },
      tx,
    );
  });
  return usage;
}
