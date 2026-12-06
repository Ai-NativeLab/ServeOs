import { db } from "@/db/client";
import { plans, planPrices, type PlanLimits, type PlanFeatures } from "./schema";

/**
 * !! PROVISIONAL — NOT CONFIRMED PRICE POINTS !!
 *
 * The SAR prices below are NOT a pricing decision. They are the EGP list
 * prices divided by this flat conversion rate and rounded UP to a whole riyal,
 * so that the per-currency mechanism has data. The rate is an approximation
 * chosen in code, not a quoted FX rate, and nobody has decided what ServeOS
 * should cost in Saudi Arabia.
 *
 * They are therefore seeded with `provisional = true` (PROVISIONAL_CURRENCIES),
 * and a tenant billing in a provisional currency CANNOT raise an invoice for
 * itself: billing settings sends it to the enquiry path instead, and the price
 * is not shown. To go live in SAR the owner confirms or replaces every `SAR`
 * figure in DEFAULT_PLANS, removes "SAR" from PROVISIONAL_CURRENCIES (and this
 * constant, and the test that ties the figures to it), and re-runs
 * `scripts/seed-plans.ts`.
 */
export const PROVISIONAL_EGP_PER_SAR = 13;
export const PROVISIONAL_CURRENCIES: readonly string[] = ["SAR"];

type Seed = {
  key: string; name: string;
  /**
   * Monthly list price per currency — THE definition of what a plan costs. It
   * is written to `plan_prices`, which is what invoices, the pricing page and
   * billing settings read. `plans.price_monthly` is only a mirror of `EGP`
   * (see seedDefaultPlans). SAR is PROVISIONAL (see above).
   */
  prices: { EGP: string; SAR: string };
  limits: PlanLimits; features: PlanFeatures;
};

/**
 * Four tiers: 0 / 499 / 699 / 1099 EGP per month, billed on a three-month
 * minimum term.
 *
 * The EXISTING KEYS ARE KEPT. `seedDefaultPlans` upserts on `key`, and
 * `subscriptions.planId` points at these rows — renaming `basic` to `free`
 * would leave the old row orphaned with live subscriptions still attached to
 * it, and add a fifth plan the pricing page would then display. So `basic`,
 * `pro` and `enterprise` keep their keys and gain new display names, and only
 * `growth` is new.
 *
 * `reservations` is false on every tier on purpose: it is a flag with no domain
 * behind it, and leaving it true on a paid tier sells a feature that does not
 * exist.
 *
 * MIGRATION NOTE: `enterprise` drops from 1499 to 1099. Any tenant already on
 * it sees a price cut at their next renewal. That is a deliberate repricing,
 * not an accident of seeding — if some tenants must stay at 1499, they need
 * moving to a grandfathered plan row before this runs in production.
 */
export const DEFAULT_PLANS: Seed[] = [
  {
    key: "basic",
    name: "Free",
    prices: { EGP: "0", SAR: "0" /* PROVISIONAL */ },
    limits: { branches: 1, staff: 2, products: 50, whatsapp_numbers: 0, orders_per_month: 200, messages_per_month: 0 },
    features: { whatsapp: false, custom_domain: false, custom_theme: false, reservations: false, advanced_analytics: false, online_ordering: true },
  },
  {
    key: "pro",
    name: "Starter",
    prices: { EGP: "499", SAR: "39" /* PROVISIONAL */ },
    limits: { branches: 3, staff: 10, products: 500, whatsapp_numbers: 1, orders_per_month: 2000, messages_per_month: 5000 },
    features: { whatsapp: true, custom_domain: false, custom_theme: true, reservations: false, advanced_analytics: false, online_ordering: true },
  },
  {
    key: "growth",
    name: "Growth",
    prices: { EGP: "699", SAR: "54" /* PROVISIONAL */ },
    limits: { branches: 5, staff: 25, products: 2000, whatsapp_numbers: 2, orders_per_month: 10000, messages_per_month: 20000 },
    features: { whatsapp: true, custom_domain: false, custom_theme: true, reservations: false, advanced_analytics: true, online_ordering: true },
  },
  {
    key: "enterprise",
    name: "Professional",
    prices: { EGP: "1099", SAR: "85" /* PROVISIONAL */ },
    limits: { branches: 50, staff: 200, products: 100000, whatsapp_numbers: 10, orders_per_month: 100000, messages_per_month: 100000 },
    features: { whatsapp: true, custom_domain: true, custom_theme: true, reservations: false, advanced_analytics: true, online_ordering: true },
  },
];

export async function seedDefaultPlans(): Promise<void> {
  for (const p of DEFAULT_PLANS) {
    // `plans.price_monthly` is a MIRROR of the EGP price, written here and
    // nowhere else. Two things still read it: the "is this plan free?" checks
    // that already hold a plan row (entitlements' Free fallback, the lifecycle
    // job, isFreePrice in the subscribe/register forks), where a join to
    // plan_prices would buy nothing because free is free in every currency; and
    // migration SQL, which cannot depend on seeded rows. Nothing PRICES from it.
    const [plan] = await db
      .insert(plans)
      .values({ key: p.key, name: p.name, priceMonthly: p.prices.EGP, currency: "EGP", limits: p.limits, features: p.features })
      .onConflictDoUpdate({
        target: plans.key,
        set: { name: p.name, priceMonthly: p.prices.EGP, limits: p.limits, features: p.features },
      })
      .returning({ id: plans.id });
    for (const [currency, priceMonthly] of Object.entries(p.prices)) {
      const provisional = PROVISIONAL_CURRENCIES.includes(currency);
      await db
        .insert(planPrices)
        .values({ planId: plan.id, currency, priceMonthly, provisional })
        .onConflictDoUpdate({ target: [planPrices.planId, planPrices.currency], set: { priceMonthly, provisional } });
    }
  }
}
