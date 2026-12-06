import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { isFreePrice } from "@/shared/plans";
import { OFFERED_TERMS } from "@/shared/billing-terms";
import { DomainError } from "@/shared/errors";
import { tenants } from "@/server/tenancy/schema";
import type { Plan } from "@/server/subscription/schema";
import { listPlans, listPlanPrices } from "@/server/subscription/service";
import { quotePlanChange, type PlanQuote } from "./service";

/**
 * What billing settings may show a tenant for one plan — decided here, on the
 * server, so the page only lays it out:
 *
 *   free      costs nothing; never bought.
 *   buy       priced in the tenant's currency: one quote per offered term
 *             (credit and start date included), each exactly what
 *             createPlanInvoice would raise.
 *   request   the price in the tenant's currency is PROVISIONAL. The tenant
 *             cannot invoice itself and is NOT shown the figure; it asks for
 *             the plan through the enquiry path (plan-request.ts).
 *   unpriced  no price at all in the tenant's currency.
 *   blocked   cannot be bought right now, with the reason (a downgrade is
 *             already scheduled).
 */
export type PlanOffer =
  | { plan: Plan; kind: "free" }
  | { plan: Plan; kind: "buy"; monthly: string; currency: string; quotes: PlanQuote[] }
  | { plan: Plan; kind: "request"; currency: string }
  | { plan: Plan; kind: "unpriced"; currency: string }
  | { plan: Plan; kind: "blocked"; reason: string };

export async function listPlanOffers(tenantId: string, now: Date = new Date()): Promise<PlanOffer[]> {
  const [tenant] = await db.select({ currency: tenants.currency }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw new Error("Unknown tenant");
  const currency = tenant.currency;
  const [allPlans, prices] = await Promise.all([listPlans(), listPlanPrices(currency)]);

  return Promise.all(allPlans.map(async (plan): Promise<PlanOffer> => {
    if (isFreePrice(plan.priceMonthly)) return { plan, kind: "free" };
    const price = prices[plan.id];
    if (!price) return { plan, kind: "unpriced", currency };
    if (price.provisional) return { plan, kind: "request", currency };
    try {
      const quotes = await Promise.all(OFFERED_TERMS.map((term) => quotePlanChange(tenantId, plan.id, term.key, now)));
      return { plan, kind: "buy", monthly: price.priceMonthly, currency, quotes };
    } catch (e) {
      if (e instanceof DomainError) return { plan, kind: "blocked", reason: e.messageFor("en") };
      throw e;
    }
  }));
}
