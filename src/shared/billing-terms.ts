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
 * Pure and dependency-free on purpose: PlanCard and PricingTerms are client
 * components and cannot import from @/server.
 */
export const BILLING_TERMS = [
  { key: "monthly", months: 1, discount: 0, offered: false },
  { key: "quarterly", months: 3, discount: 0, offered: true },
  { key: "halfYearly", months: 6, discount: 0.1, offered: true },
  { key: "annual", months: 12, discount: 0.2, offered: true },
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

/** Total charged for one term, in whole currency units. */
export function termTotal(priceMonthly: number, months: number, discount: number): number {
  return Math.round(priceMonthly * months * (1 - discount));
}

/** What that total works out to per month — the number buyers compare on. */
export function monthlyEquivalent(priceMonthly: number, months: number, discount: number): number {
  return Math.round(termTotal(priceMonthly, months, discount) / months);
}

/** The invoice amount for a term, as a numeric string for a money column. It is
 *  `termTotal`, so an invoice can never disagree with the price shown. */
export function termAmount(priceMonthly: string | number, key: BillingTermKey): string {
  const term = billingTerm(key);
  return termTotal(Number(priceMonthly), term.months, term.discount).toFixed(2);
}

/** A term invoice's contribution to monthly recurring revenue. */
export function monthlyNormalised(amount: string | number, termMonths: number): number {
  return Number(amount) / Math.max(1, termMonths);
}

/** `from` plus `months` calendar months (UTC), clamped to the month's last day
 *  so 31 January + 1 month is 28/29 February rather than 3 March. */
export function addTermMonths(from: Date, months: number): Date {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}
