import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { checkUsage, incrementUsage, reserveUsage, refundUsage, usageRemaining, QuotaExceededError } from "@/server/entitlements";

let n = 0;
async function tenantOn(plan: string) {
  const [t] = await db.insert(tenants).values({ slug: `rsv-${n++}`, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, plan);
  return t.id;
}

describe("reserveUsage — the plan's messages_per_month, enforced (#229)", () => {
  it("grants up to the remainder and never past the limit", async () => {
    const id = await tenantOn("pro"); // 5000 / month
    await incrementUsage(id, "messages", 4998);
    expect(await usageRemaining(id, "messages")).toEqual({ limit: 5000, used: 4998, remaining: 2 });
    expect(await reserveUsage(id, "messages", 5)).toBe(2);
    expect(await reserveUsage(id, "messages", 1)).toBe(0);
    await expect(checkUsage(id, "messages")).rejects.toBeInstanceOf(QuotaExceededError);
  });

  it("grants nothing on a plan without messages", async () => {
    const id = await tenantOn("basic"); // 0 / month
    expect(await reserveUsage(id, "messages", 1)).toBe(0);
  });

  it("is atomic: concurrent reservations together never exceed the limit", async () => {
    const id = await tenantOn("pro");
    await incrementUsage(id, "messages", 4990);
    const got = await Promise.all(Array.from({ length: 20 }, () => reserveUsage(id, "messages", 1)));
    expect(got.reduce((a, b) => a + b, 0)).toBe(10);
    expect((await usageRemaining(id, "messages")).used).toBe(5000);
  });

  it("refundUsage gives back units for a send that did not happen, never below zero", async () => {
    const id = await tenantOn("pro");
    expect(await reserveUsage(id, "messages", 3)).toBe(3);
    await refundUsage(id, "messages", 1);
    expect((await usageRemaining(id, "messages")).used).toBe(2);
    await refundUsage(id, "messages", 10);
    expect((await usageRemaining(id, "messages")).used).toBe(0);
  });
});
