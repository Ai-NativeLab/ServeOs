import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { plans, subscriptions, usageCounters } from "@/server/subscription/schema";
import { isSubscriptionEntitled } from "@/server/subscription/entitled";
import type { Plan, PlanLimits, PlanFeatures, Subscription } from "@/server/subscription/schema";
import { notify } from "@/server/notifications/service";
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
    .select({ plan: plans, subscription: subscriptions })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  if (!row) throw new Error(`No plan for tenant ${tenantId}`);
  const base = { subscribedPlan: row.plan, subscription: row.subscription };
  if (isSubscriptionEntitled(row.subscription, now)) return { ...base, plan: row.plan, lapsed: false };
  const free = await freePlan();
  // No free plan to fall back to (a deployment that never seeded one): keep the
  // subscribed plan rather than leave the tenant with no plan at all.
  if (!free) return { ...base, plan: row.plan, lapsed: false };
  return { ...base, plan: free, lapsed: free.id !== row.plan.id };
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

/** The current billing period for usage: the first day of this month. */
function usagePeriodStart(now: Date = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

function usageState(used: number, limit: number, graceLimit: number): UsageState {
  if (used >= graceLimit) return "exceeded";
  if (used >= limit) return "grace";
  if (limit > 0 && used >= Math.ceil((limit * USAGE_WARNING_PERCENT) / 100)) return "warning";
  return "ok";
}

async function usageRow(tenantId: string, metric: UsageMetric) {
  const [row] = await db
    .select()
    .from(usageCounters)
    .where(and(
      eq(usageCounters.tenantId, tenantId),
      eq(usageCounters.metric, metric),
      eq(usageCounters.periodStart, usagePeriodStart()),
    ))
    .limit(1);
  return row ?? null;
}

/** Where a tenant stands against a monthly cap, including its grace band. */
export async function getUsage(tenantId: string, metric: UsageMetric): Promise<Usage> {
  const { plan } = await getEffectivePlan(tenantId);
  const limit = plan.limits[METRIC_LIMIT[metric]];
  const graceLimit = limit + Math.ceil((limit * USAGE_GRACE_PERCENT) / 100);
  const used = (await usageRow(tenantId, metric))?.count ?? 0;
  return { metric, used, limit, graceLimit, state: usageState(used, limit, graceLimit) };
}

/**
 * Throws QuotaExceededError once usage is past the cap AND its grace band.
 *
 * Call it on the MERCHANT's side of the business only. It is deliberately not
 * called when an order is placed: a shopper's order is never refused because of
 * the merchant's plan (see ordering/service.ts). For `orders` the callers are
 * the merchant's own growth actions — adding products, branches and staff.
 */
export async function checkUsage(tenantId: string, metric: UsageMetric): Promise<void> {
  const usage = await getUsage(tenantId, metric);
  if (usage.state === "exceeded") throw new QuotaExceededError(metric, usage.limit, usage.used);
}

/**
 * Increments the usage counter for the current billing period (first day of the
 * month, matching checkUsage). usage_counters is a control table (not RLS-backed),
 * so this uses the plain db client. Read-then-write avoids needing a unique
 * constraint; a rare double-increment race is acceptable for non-critical metering.
 */
export async function incrementUsage(tenantId: string, metric: UsageMetric, by = 1): Promise<void> {
  const row = await usageRow(tenantId, metric);
  if (row) {
    await db.update(usageCounters).set({ count: row.count + by }).where(eq(usageCounters.id, row.id));
  } else {
    await db.insert(usageCounters).values({ tenantId, metric, periodStart: usagePeriodStart(), count: by });
  }
}

const ALERT_LEVEL: Record<UsageState, number> = { ok: 0, warning: 1, grace: 2, exceeded: 3 };
const METRIC_NOUN: Record<UsageMetric, string> = { orders: "orders", messages: "WhatsApp messages" };

function usageAlert(usage: Usage): { title: string; body: string; severity: "warning" | "critical" } {
  const noun = METRIC_NOUN[usage.metric];
  const consequence = usage.metric === "orders"
    ? "you won't be able to add products, branches or staff until next month or until you upgrade. Customers can keep ordering."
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
 */
export async function meterUsage(tenantId: string, metric: UsageMetric): Promise<Usage> {
  await incrementUsage(tenantId, metric);
  const usage = await getUsage(tenantId, metric);
  const level = ALERT_LEVEL[usage.state];
  const row = await usageRow(tenantId, metric);
  if (!row || level <= row.alertLevel) return usage;
  await db.update(usageCounters).set({ alertLevel: level }).where(eq(usageCounters.id, row.id));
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
  });
  return usage;
}
