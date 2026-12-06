/**
 * Billing terms: the ONE definition the pricing page, the dashboard's upgrade
 * form, the invoice amount and the activation length all read.
 *
 * Before this file the pricing page advertised quarterly / half-yearly / annual
 * terms with 10% and 20% discounts as "display maths only", while billing
 * invoiced one month and activation ran one month — a buyer could not actually
 * purchase what the page showed.
 *
 * `offered` is the commercial rule, kept separate from what the code supports:
 * the three-month minimum commitment is a pricing decision (see the pricing
 * page copy), so `monthly` exists — it is the term of every invoice raised
 * before terms existed, and of an admin-raised one-off — but buyers are not
 * offered it. Offering it is a one-word change here, not a code change.
 *
 * NO FLOATS. Discounts are integer basis points and every amount is computed in
 * integer minor units: `499 * 6 * 0.9` is 2694.6000000000004 in floating point,
 * and a billing module that rounds that is one unlucky price away from an
 * invoice that is a unit off the price shown.
 *
 * Pure and dependency-free on purpose: PlanCard and PricingTerms are client
 * components and cannot import from @/server.
 */
export const BILLING_TERMS = [
  // `offered: false` is an OWNER decision (the pricing page's three-month minimum), not a technical limit.
  { key: "monthly", months: 1, discountBps: 0, offered: false },
  { key: "quarterly", months: 3, discountBps: 0, offered: true },
  { key: "halfYearly", months: 6, discountBps: 1000, offered: true },
  { key: "annual", months: 12, discountBps: 2000, offered: true },
] as const;

export type BillingTerm = (typeof BILLING_TERMS)[number];
export type BillingTermKey = BillingTerm["key"];
export type OfferedTerm = Extract<BillingTerm, { offered: true }>;
export type OfferedTermKey = OfferedTerm["key"];

/** The terms a buyer can choose, on the pricing page and in billing settings. */
export const OFFERED_TERMS: readonly OfferedTerm[] = BILLING_TERMS.filter(
  (t): t is OfferedTerm => t.offered,
);

export const DEFAULT_TERM_KEY: OfferedTermKey = "quarterly";

export function isBillingTermKey(key: string): key is BillingTermKey {
  return BILLING_TERMS.some((t) => t.key === key);
}

export function billingTerm(key: string): BillingTerm {
  const term = BILLING_TERMS.find((t) => t.key === key);
  if (!term) throw new Error(`Unknown billing term: ${key}`);
  return term;
}

const BPS = 10_000;
const MINOR_PER_UNIT = 100;

/**
 * A decimal amount ("499", "1099.99", or a JS number) as integer minor units,
 * parsed from its digits — never multiplied as a float. Digits beyond the
 * second decimal are dropped.
 */
export function toMinorUnits(amount: string | number): number {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
  if (!match) throw new Error(`Not a money amount: ${amount}`);
  const fraction = (match[2] ?? "").padEnd(2, "0").slice(0, 2);
  return Number(match[1]) * MINOR_PER_UNIT + Number(fraction);
}

/** Integer minor units as a two-decimal string, by digits. For display and for
 *  tests; values written to a money column go through the server's `money()`. */
export function fromMinorUnits(minor: number): string {
  const whole = Math.floor(minor / MINOR_PER_UNIT);
  return `${whole}.${String(minor % MINOR_PER_UNIT).padStart(2, "0")}`;
}

/** Integer division rounded half-up — the only rounding this module does. */
function divRound(numerator: number, denominator: number): number {
  return Math.floor((numerator * 2 + denominator) / (denominator * 2));
}

/** Total charged for one term, in whole currency units (rounded half-up). */
export function termTotal(priceMonthly: string | number, months: number, discountBps: number): number {
  const discountedMinorBps = toMinorUnits(priceMonthly) * months * (BPS - discountBps);
  return divRound(discountedMinorBps, BPS * MINOR_PER_UNIT);
}

/** What that total works out to per month — the number buyers compare on. */
export function monthlyEquivalent(priceMonthly: string | number, months: number, discountBps: number): number {
  return divRound(termTotal(priceMonthly, months, discountBps), months);
}

/**
 * `from` plus `months` calendar months (UTC).
 *
 * `anchorDay` is the day of the month the subscription bills on. It defaults to
 * `from`'s own day, and a short month clamps to its last day (31 January + 1
 * month is 28/29 February, not 3 March). Passing the ORIGINAL anchor when
 * extending from a clamped date is what stops the day drifting: 28 February + 1
 * month with an anchor of 31 is 31 March, so a month-end subscription stays
 * month-end instead of settling on the 28th for ever.
 */
export function addTermMonths(from: Date, months: number, anchorDay: number = from.getUTCDate()): Date {
  const d = new Date(from);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(anchorDay, lastDay));
  return d;
}
