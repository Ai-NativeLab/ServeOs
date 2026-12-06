import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { registerTenant } from "@/server/onboarding/service";
import { plans, subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { listPlanOffers } from "./offers";

let n = 0;
async function tenant(country: "EG" | "SA") {
  await seedDefaultPlans();
  const i = n++;
  const { tenantId } = await registerTenant({
    restaurantName: `Offer ${i}`, slug: `offer-${i}`, country, ownerName: "O", email: `o${i}@offer.test`, password: "x", vertical: "restaurant",
  });
  return tenantId;
}

describe("what billing settings offers a tenant", () => {
  it("offers an Egyptian tenant every paid plan on the three offered terms, at the pricing page's figures", async () => {
    const offers = await listPlanOffers(await tenant("EG"));
    expect(offers.map((o) => [o.plan.key, o.kind])).toEqual([["basic", "free"], ["pro", "buy"], ["growth", "buy"], ["enterprise", "buy"]]);
    const pro = offers[1];
    if (pro.kind !== "buy") throw new Error("unreachable");
    expect(pro).toMatchObject({ monthly: "499", currency: "EGP" });
    expect(pro.quotes.map((q) => [q.term, q.amount])).toEqual([["quarterly", "1497.00"], ["halfYearly", "2695.00"], ["annual", "4790.00"]]);
    expect(pro.quotes.every((q) => q.kind === "new" && q.credit === "0.00")).toBe(true);
  });

  it("sends a Saudi tenant to the enquiry path, and shows it no provisional price", async () => {
    const offers = await listPlanOffers(await tenant("SA"));
    const paid = offers.filter((o) => o.kind !== "free");
    expect(paid.map((o) => o.kind)).toEqual(["request", "request", "request"]);
    // Nothing in a "request" offer carries a figure the page could print.
    expect(JSON.stringify(paid)).not.toMatch(/"(monthly|amount|gross)"/);
  });

  it("says a plan is unpriced in a currency it has no price for", async () => {
    const tenantId = await tenant("EG");
    await db.update(tenants).set({ currency: "AED" }).where(eq(tenants.id, tenantId));
    expect((await listPlanOffers(tenantId)).filter((o) => o.kind !== "free").map((o) => o.kind)).toEqual(["unpriced", "unpriced", "unpriced"]);
  });

  it("offers only upgrades while a downgrade is waiting, and says why", async () => {
    const tenantId = await tenant("EG");
    const byKey = Object.fromEntries((await db.select().from(plans)).map((p) => [p.key, p.id]));
    await db.update(subscriptions).set({
      planId: byKey.growth, status: "active",
      currentPeriodStart: new Date(Date.now() - 50 * 86_400_000), currentPeriodEnd: new Date(Date.now() + 40 * 86_400_000),
      pendingPlanId: byKey.pro, pendingTermMonths: 3, pendingPeriodEnd: new Date(Date.now() + 130 * 86_400_000),
    }).where(eq(subscriptions.tenantId, tenantId));

    const offers = Object.fromEntries((await listPlanOffers(tenantId)).map((o) => [o.plan.key, o]));
    expect(offers.pro.kind).toBe("blocked");
    expect(offers.growth.kind).toBe("blocked");
    expect(offers.enterprise.kind).toBe("buy");
    if (offers.pro.kind !== "blocked") throw new Error("unreachable");
    expect(offers.pro.reason).toMatch(/already scheduled/);
  });
});
