import type { Subscription } from "./schema";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a subscription that has PAID BEFORE keeps its plan after the paid
 * period ends without a renewal. A trial that was never paid gets no grace: it
 * loses paid features on its end date.
 */
export const PAST_DUE_GRACE_DAYS = 7;

export type SubscriptionDates = Pick<
  Subscription,
  "status" | "trialEndsAt" | "currentPeriodEnd" | "dunningAnchorAt"
>;

const later = (a: Date | null, b: Date | null): Date | null =>
  a && b ? (a > b ? a : b) : a ?? b;

/**
 * The instant the overdue clock runs from: the end of the trial or of the paid
 * period — or, after a rejected payment proof, the later instant that rejection
 * moved it to (`dunning_anchor_at`, see `resumedDunningAnchor`).
 */
export function overdueAnchor(sub: SubscriptionDates): Date | null {
  // An `active` subscription is measured by its period alone: one with no
  // period (a Free-plan trial that completed) has no end, whatever its old
  // trial date says. Only `past_due` falls back to the trial date — that is the
  // unpaid trial the job moved on.
  const base = sub.status === "trialing" ? sub.trialEndsAt
    : sub.status === "active" ? sub.currentPeriodEnd
    : sub.currentPeriodEnd ?? sub.trialEndsAt;
  return base ? later(base, sub.dunningAnchorAt) : null;
}

/**
 * The instant a subscription stops carrying its plan, or null if it has no end
 * (a Free-plan subscription with no period). A trial lapses at its anchor; a
 * subscription that has a paid period behind it lapses `PAST_DUE_GRACE_DAYS`
 * after it.
 */
export function lapsesAt(sub: SubscriptionDates): Date | null {
  const anchor = overdueAnchor(sub);
  if (!anchor) return null;
  const paidBefore = sub.status !== "trialing" && sub.currentPeriodEnd !== null;
  return paidBefore ? new Date(anchor.getTime() + PAST_DUE_GRACE_DAYS * DAY_MS) : anchor;
}

/**
 * THE RULE for whether a subscription still carries its plan. Pure, and decided
 * from the dates — not from `status` alone — so a tenant stops being entitled on
 * the end date even if the lifecycle job has not run yet, and a late job can
 * never extend anyone's access.
 *
 *   trialing  → until the trial ends
 *   active    → while the period runs, plus the grace period (no period at all
 *               means no end: a Free-plan subscription)
 *   past_due  → inside the grace period of a paid period; an unpaid trial has none
 *   suspended / canceled → never
 *
 * A PAYMENT AWAITING VERIFICATION PAUSES THE CLOCK. `pendingProofAt` is when the
 * tenant submitted proof for an invoice still in `pending_verification`; if that
 * was before the subscription would have lapsed, it stays entitled until an
 * admin decides — a tenant who has paid is not dropped to Free because nobody
 * has looked at the proof yet. Proof submitted AFTER the lapse pauses nothing:
 * the plan comes back when the payment is confirmed, not when it is claimed.
 *
 * Not entitled means the Free plan applies (see entitlements.getEffectivePlan),
 * never that the tenant is switched off.
 */
export function isSubscriptionEntitled(
  sub: SubscriptionDates,
  now: Date = new Date(),
  pendingProofAt: Date | null = null,
): boolean {
  if (sub.status === "suspended" || sub.status === "canceled") return false;
  const lapse = lapsesAt(sub);
  if (lapse === null) return sub.status !== "past_due";
  if (now < lapse) return true;
  return pendingProofAt !== null && pendingProofAt <= lapse;
}

/**
 * Where the overdue clock restarts when an admin REJECTS a payment proof: the
 * time the proof spent awaiting verification after the period ended is handed
 * back, so the tenant resumes with exactly the grace it had left when it
 * submitted — no less (it is not punished for a slow review) and no more (a
 * bogus proof buys only the review time, never a fresh grace period).
 *
 * Returns the new anchor, or null when nothing was paused: the period had not
 * ended yet, or the subscription had already lapsed when the proof arrived.
 */
export function resumedDunningAnchor(
  sub: SubscriptionDates,
  proofSubmittedAt: Date | null,
  now: Date = new Date(),
): Date | null {
  const anchor = overdueAnchor(sub);
  const lapse = lapsesAt(sub);
  if (!anchor || !lapse || now <= anchor) return null;
  const submitted = proofSubmittedAt ?? now;
  if (submitted > lapse) return null;
  const pausedFrom = submitted > anchor ? submitted : anchor;
  return new Date(anchor.getTime() + (now.getTime() - pausedFrom.getTime()));
}

export type PendingPlanFields = Pick<
  Subscription,
  "status" | "planId" | "termMonths" | "currentPeriodStart" | "currentPeriodEnd" | "pendingPlanId" | "pendingTermMonths" | "pendingPeriodEnd"
>;

/** Whether a paid-for downgrade is due: the period it was waiting on has ended. */
export function pendingPlanIsDue(sub: PendingPlanFields, now: Date = new Date()): boolean {
  return sub.status === "active" && sub.pendingPlanId !== null && sub.pendingPeriodEnd !== null
    && sub.currentPeriodEnd !== null && sub.currentPeriodEnd <= now;
}
