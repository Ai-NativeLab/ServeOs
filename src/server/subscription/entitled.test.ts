import { describe, it, expect } from "vitest";
import { isSubscriptionEntitled, lapsesAt, resumedDunningAnchor, pendingPlanIsDue, type SubscriptionDates } from "./entitled";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00Z");
const at = (days: number) => new Date(NOW.getTime() + days * DAY);
const sub = (patch: Partial<SubscriptionDates>): SubscriptionDates =>
  ({ status: "active", trialEndsAt: null, currentPeriodEnd: null, dunningAnchorAt: null, ...patch });

describe("isSubscriptionEntitled", () => {
  it("carries a trial until its end date and not a moment longer", () => {
    expect(isSubscriptionEntitled(sub({ status: "trialing", trialEndsAt: at(1) }), NOW)).toBe(true);
    expect(isSubscriptionEntitled(sub({ status: "trialing", trialEndsAt: at(-0.01) }), NOW)).toBe(false);
  });

  it("carries a paid period for seven days of grace after it ends", () => {
    expect(isSubscriptionEntitled(sub({ status: "active", currentPeriodEnd: at(-6) }), NOW)).toBe(true);
    expect(isSubscriptionEntitled(sub({ status: "past_due", currentPeriodEnd: at(-6) }), NOW)).toBe(true);
    expect(isSubscriptionEntitled(sub({ status: "past_due", currentPeriodEnd: at(-8) }), NOW)).toBe(false);
  });

  it("gives an unpaid trial that the job has moved to past_due no grace", () => {
    expect(isSubscriptionEntitled(sub({ status: "past_due", trialEndsAt: at(-1) }), NOW)).toBe(false);
  });

  it("treats an active subscription with no period as having no end, whatever its old trial date", () => {
    expect(isSubscriptionEntitled(sub({ status: "active", trialEndsAt: at(-100) }), NOW)).toBe(true);
    expect(lapsesAt(sub({ status: "active", trialEndsAt: at(-100) }))).toBeNull();
  });

  it("never carries a suspended or canceled subscription, proof pending or not", () => {
    expect(isSubscriptionEntitled(sub({ status: "suspended", currentPeriodEnd: at(30) }), NOW, at(-1))).toBe(false);
    expect(isSubscriptionEntitled(sub({ status: "canceled", currentPeriodEnd: at(30) }), NOW, at(-1))).toBe(false);
  });

  it("pauses the clock while a payment proof submitted in time awaits verification", () => {
    const lapsedPaid = sub({ status: "past_due", currentPeriodEnd: at(-20) }); // grace ended 13 days ago
    expect(isSubscriptionEntitled(lapsedPaid, NOW)).toBe(false);
    expect(isSubscriptionEntitled(lapsedPaid, NOW, at(-15))).toBe(true);  // proof on day 5 of the grace
    expect(isSubscriptionEntitled(lapsedPaid, NOW, at(-10))).toBe(false); // proof after it had lapsed

    const endedTrial = sub({ status: "trialing", trialEndsAt: at(-3) });
    expect(isSubscriptionEntitled(endedTrial, NOW, at(-4))).toBe(true);
    expect(isSubscriptionEntitled(endedTrial, NOW, at(-2))).toBe(false);
  });
});

describe("resumedDunningAnchor", () => {
  it("hands back the days a proof spent in review, so the remaining grace survives a rejection", () => {
    // Period ended 12 days ago; proof on day 2; rejected now: 5 days of grace were left then, and are left now.
    const s = sub({ status: "past_due", currentPeriodEnd: at(-12) });
    const anchor = resumedDunningAnchor(s, at(-10), NOW)!;
    expect(anchor.getTime()).toBe(at(-2).getTime());
    expect(lapsesAt({ ...s, dunningAnchorAt: anchor })!.getTime()).toBe(at(5).getTime());
  });

  it("starts the grace at the decision when the proof was in before the period ended", () => {
    const s = sub({ status: "active", currentPeriodEnd: at(-4) });
    expect(resumedDunningAnchor(s, at(-6), NOW)!.getTime()).toBe(NOW.getTime());
  });

  it("ends an unpaid trial at the decision, with nothing extra", () => {
    const s = sub({ status: "trialing", trialEndsAt: at(-3) });
    const anchor = resumedDunningAnchor(s, at(-5), NOW)!;
    expect(isSubscriptionEntitled({ ...s, dunningAnchorAt: anchor }, new Date(NOW.getTime() + 1))).toBe(false);
  });

  it("changes nothing when the period has not ended, or had already lapsed when the proof arrived", () => {
    expect(resumedDunningAnchor(sub({ status: "active", currentPeriodEnd: at(10) }), at(-1), NOW)).toBeNull();
    expect(resumedDunningAnchor(sub({ status: "past_due", currentPeriodEnd: at(-30) }), at(-2), NOW)).toBeNull();
  });

  it("cannot be farmed: a second rejected proof gets only what was left after the first", () => {
    let s = sub({ status: "past_due", currentPeriodEnd: at(-12) });
    s = { ...s, dunningAnchorAt: resumedDunningAnchor(s, at(-10), at(-6)) }; // first proof: day 2 → rejected day 6
    // 3 real days pass with nothing pending, then a second proof is rejected today.
    const second = resumedDunningAnchor(s, at(-3), NOW)!;
    // Grace used: 2 days before the first proof + 3 between the two = 5 of 7.
    expect(lapsesAt({ ...s, dunningAnchorAt: second })!.getTime()).toBe(at(2).getTime());
  });
});

describe("pendingPlanIsDue", () => {
  const base = { status: "active" as const, planId: "a", termMonths: 3, currentPeriodStart: at(-90), pendingPlanId: "b", pendingTermMonths: 3, pendingPeriodEnd: at(90) };
  it("is due once the period the downgrade was waiting on has ended", () => {
    expect(pendingPlanIsDue({ ...base, currentPeriodEnd: at(-0.1) }, NOW)).toBe(true);
    expect(pendingPlanIsDue({ ...base, currentPeriodEnd: at(3) }, NOW)).toBe(false);
    expect(pendingPlanIsDue({ ...base, currentPeriodEnd: at(-1), pendingPlanId: null }, NOW)).toBe(false);
  });
});
