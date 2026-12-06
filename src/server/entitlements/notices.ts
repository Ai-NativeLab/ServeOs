import { PAST_DUE_GRACE_DAYS } from "@/server/subscription/entitled";
import { getEffectivePlan, getUsage, type UsageMetric, type UsageState } from "./service";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What the merchant needs telling about their plan, right now — the data
 * behind the dashboard's upgrade prompt. One function so the banner on every
 * dashboard page and the billing screen cannot disagree about it.
 */
export type PlanNotice =
  /** The subscription no longer carries its plan; the Free plan's limits apply. */
  | { kind: "plan_lapsed"; planName: string; reason: "trial_ended" | "unpaid" | "canceled" }
  /** A paid period has ended; the plan is kept until `graceEndsAt`. */
  | { kind: "payment_overdue"; planName: string; graceEndsAt: Date }
  /** A monthly cap is close (`warning`), reached (`grace`) or used up (`exceeded`). */
  | { kind: "usage"; metric: UsageMetric; state: Exclude<UsageState, "ok">; used: number; limit: number; graceLimit: number };

export async function getPlanNotices(tenantId: string, now: Date = new Date()): Promise<PlanNotice[]> {
  const notices: PlanNotice[] = [];
  const { plan, subscribedPlan, subscription: sub, lapsed } = await getEffectivePlan(tenantId, now);

  if (lapsed) {
    const reason = sub.status === "canceled" ? "canceled" : sub.currentPeriodEnd ? "unpaid" : "trial_ended";
    notices.push({ kind: "plan_lapsed", planName: subscribedPlan.name, reason });
  } else if (sub.currentPeriodEnd && sub.currentPeriodEnd <= now && (sub.status === "active" || sub.status === "past_due")) {
    notices.push({
      kind: "payment_overdue",
      planName: subscribedPlan.name,
      graceEndsAt: new Date(sub.currentPeriodEnd.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS),
    });
  }

  const metrics: UsageMetric[] = plan.limits.messages_per_month > 0 ? ["orders", "messages"] : ["orders"];
  for (const metric of metrics) {
    const usage = await getUsage(tenantId, metric);
    if (usage.state === "ok") continue;
    notices.push({ kind: "usage", metric, state: usage.state, used: usage.used, limit: usage.limit, graceLimit: usage.graceLimit });
  }
  return notices;
}
