/**
 * Billing terms shown on the pricing section. Quarterly is the minimum
 * commitment — there is no monthly term on offer, by design.
 *
 * NOT display maths any more: these are re-exports of the shared definition in
 * `@/shared/billing-terms`, which is also what raises the invoice and sets the
 * activation length. Change a discount there and the page, the invoice and the
 * subscription period all move together.
 */
import { OFFERED_TERMS, type OfferedTerm, type OfferedTermKey } from "@/shared/billing-terms";

export { termTotal, monthlyEquivalent } from "@/shared/billing-terms";

export const TERMS = OFFERED_TERMS;

export type Term = OfferedTerm;
export type TermKey = OfferedTermKey;
