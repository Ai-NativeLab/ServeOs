import type { Subscription } from "./schema";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a subscription that has PAID BEFORE keeps its plan after the paid
 * period ends without a renewal. A trial that was never paid gets no grace: it
 * loses paid features on its end date.
 */
export const PAST_DUE_GRACE_DAYS = 7;
type SubscriptionDates = Pick<Subscription, "status" | "trialEndsAt" | "currentPeriodEnd">;

/**
 * THE RULE for whether a subscription still carries its plan. Pure, and decided
 * from the dates — not from `status` alone — so a tenant stops being entitled on
 * the end date even if the lifecycle job has not run yet, and a late job can
 * never extend anyone's access.
 *
 *   trialing  → until trial_ends_at
 *   active    → while the paid period runs, plus the grace period (a period of
 *               null is an admin-forced subscription with no end)
 *   past_due  → only a subscription that has a paid period behind it, and only
 *               inside the grace period; an unpaid trial has none
 *   suspended / canceled → never
 *
 * Not entitled means the Free plan applies (see entitlements.getEffectivePlan),
 * never that the tenant is switched off.
 */
export function isSubscriptionEntitled(sub: SubscriptionDates, now: Date = new Date()): boolean {
  const graceEnd = sub.currentPeriodEnd
    ? new Date(sub.currentPeriodEnd.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS)
    : null;
  switch (sub.status) {
    case "trialing":
      return sub.trialEndsAt === null || now < sub.trialEndsAt;
    case "active":
      return graceEnd === null || now < graceEnd;
    case "past_due":
      return graceEnd !== null && now < graceEnd;
    default:
      return false;
  }
}

