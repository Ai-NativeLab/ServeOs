import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { plans, subscriptions } from "@/server/subscription/schema";
import { getPageEntitlements, MAX_CUSTOM_PAGES } from "./index";

let n = 0;
async function onPlan(key: string) {
  const [t] = await db.insert(tenants).values({ slug: `ent-pages-${n++}`, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const [plan] = await db.select().from(plans).where(eq(plans.key, key));
  await db.update(subscriptions).set({ planId: plan.id }).where(eq(subscriptions.tenantId, t.id));
  return t.id;
}

describe("page entitlements (#238)", () => {
  it("every plan, Free included, gets home sections and the policy pages", async () => {
    for (const key of ["basic", "pro", "growth", "enterprise"]) {
      const e = await getPageEntitlements(await onPlan(key));
      expect(e.homeSections, key).toBe(true);
      expect(e.policyPages, key).toBe(true);
    }
  });

  it("custom pages come with the plans that include custom_theme (Starter and up), capped", async () => {
    expect(await getPageEntitlements(await onPlan("basic"))).toMatchObject({ customPages: false, maxCustomPages: 0 });
    for (const key of ["pro", "growth", "enterprise"]) {
      expect(await getPageEntitlements(await onPlan(key)), key).toMatchObject({ customPages: true, maxCustomPages: MAX_CUSTOM_PAGES });
    }
  });

  it("a store without a plan gets no custom pages", async () => {
    const [t] = await db.insert(tenants).values({ slug: `ent-pages-${n++}`, name: "T", country: "EG" }).returning();
    expect((await getPageEntitlements(t.id)).customPages).toBe(false);
  });
});
