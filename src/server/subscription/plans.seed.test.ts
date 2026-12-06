import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { and, eq } from "drizzle-orm";
import { plans, planPrices } from "./schema";
import { seedDefaultPlans, DEFAULT_PLANS, PROVISIONAL_EGP_PER_SAR } from "./plans.seed";
import { getPlanPrice, listPlans } from "./service";
import { PlanPriceUnavailableError } from "./errors";

describe("seedDefaultPlans", () => {
  it("is idempotent and inserts the four tiers", async () => {
    await seedDefaultPlans();
    await seedDefaultPlans(); // second run must not duplicate
    const rows = await db.select().from(plans);
    expect(rows).toHaveLength(DEFAULT_PLANS.length);
    // Keys are deliberately unchanged from the three-tier era: subscriptions
    // point at these rows, so renaming basic → free would orphan live
    // subscriptions and leave a fifth plan for the pricing page to display.
    expect(rows.map((r) => r.key).sort()).toEqual(["basic", "enterprise", "growth", "pro"]);
  });

  it("sells no tier on a feature that does not exist", async () => {
    // `reservations` is a flag with no domain behind it. True on any tier and
    // the pricing page advertises something the product cannot do.
    expect(DEFAULT_PLANS.every((p) => p.features.reservations === false)).toBe(true);
  });

  it("prices the four tiers at 0 / 499 / 699 / 1099", async () => {
    const byPrice = [...DEFAULT_PLANS].sort((a, b) => Number(a.prices.EGP) - Number(b.prices.EGP));
    expect(byPrice.map((p) => p.prices.EGP)).toEqual(["0", "499", "699", "1099"]);
  });
});

describe("per-currency plan prices", () => {
  it("seeds every plan with an EGP and a SAR monthly price, idempotently", async () => {
    await seedDefaultPlans();
    await seedDefaultPlans();
    const rows = await db.select().from(planPrices);
    expect(rows).toHaveLength(DEFAULT_PLANS.length * 2);
    expect([...new Set(rows.map((r) => r.currency))].sort()).toEqual(["EGP", "SAR"]);
  });

  it("derives the provisional SAR prices from EGP at the stated rate, rounded up to a whole riyal", () => {
    for (const p of DEFAULT_PLANS) {
      expect(p.prices.SAR).toBe(String(Math.ceil(Number(p.prices.EGP) / PROVISIONAL_EGP_PER_SAR)));
    }
  });

  it("flags every SAR price provisional and no EGP price", async () => {
    await seedDefaultPlans();
    const rows = await db.select().from(planPrices);
    expect(rows.filter((r) => r.currency === "SAR").every((r) => r.provisional)).toBe(true);
    expect(rows.filter((r) => r.currency === "EGP").some((r) => r.provisional)).toBe(false);
  });

  it("looks a plan's price up in the tenant's currency", async () => {
    await seedDefaultPlans();
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    expect(await getPlanPrice(pro.id, "EGP")).toEqual({ priceMonthly: "499", currency: "EGP", provisional: false });
    expect(await getPlanPrice(pro.id, "SAR")).toEqual({ priceMonthly: "39", currency: "SAR", provisional: true });
  });

  it("keeps plans.price_monthly as a mirror of the EGP price, and lists plans priced from plan_prices", async () => {
    await seedDefaultPlans();
    for (const row of await db.select().from(plans)) {
      expect(row.priceMonthly).toBe(DEFAULT_PLANS.find((p) => p.key === row.key)!.prices.EGP);
    }
    // plan_prices is the truth: a price changed there is what listPlans reports.
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    await db.update(planPrices).set({ priceMonthly: "549" }).where(and(eq(planPrices.planId, pro.id), eq(planPrices.currency, "EGP")));
    expect((await listPlans()).find((p) => p.key === "pro")!.priceMonthly).toBe("549");
  });

  it("refuses to price a plan in a currency it has no price for, rather than fall back to EGP", async () => {
    await seedDefaultPlans();
    const [pro] = await db.select().from(plans).where(eq(plans.key, "pro")).limit(1);
    await expect(getPlanPrice(pro.id, "AED")).rejects.toBeInstanceOf(PlanPriceUnavailableError);
  });
});
