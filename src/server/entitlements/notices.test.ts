import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { subscriptions } from "@/server/subscription/schema";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { incrementUsage } from "./service";
import { getPlanNotices } from "./notices";

const DAY = 24 * 60 * 60 * 1000;

async function tenantOn(planKey: string) {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug: "notice", name: "T", country: "EG" }).returning();
  await startTrial(t.id, planKey);
  return t.id;
}
const patchSub = (tenantId: string, patch: Partial<typeof subscriptions.$inferInsert>) =>
  db.update(subscriptions).set(patch).where(eq(subscriptions.tenantId, tenantId));

describe("the merchant's plan notices", () => {
  it("has nothing to say to a tenant inside its plan", async () => {
    expect(await getPlanNotices(await tenantOn("pro"))).toEqual([]);
  });

  it("tells a tenant whose trial ended unpaid that it is on the Free plan's limits", async () => {
    const t = await tenantOn("pro");
    await patchSub(t, { trialEndsAt: new Date(Date.now() - DAY) });
    expect(await getPlanNotices(t)).toEqual([{ kind: "plan_lapsed", planName: "Starter", reason: "trial_ended" }]);
  });

  it("warns a paying tenant in its grace period when the plan will be lost", async () => {
    const t = await tenantOn("pro");
    const periodEnd = new Date(Date.now() - 2 * DAY);
    await patchSub(t, { status: "past_due", currentPeriodEnd: periodEnd });
    expect(await getPlanNotices(t)).toEqual([
      { kind: "payment_overdue", planName: "Starter", graceEndsAt: new Date(periodEnd.getTime() + 7 * DAY) },
    ]);
  });

  it("prompts an upgrade from 80% of the monthly orders, and says when the cap has bitten", async () => {
    const t = await tenantOn("basic"); // 200 orders, grace band to 220
    await incrementUsage(t, "orders", 160);
    expect(await getPlanNotices(t)).toEqual([
      { kind: "usage", metric: "orders", state: "warning", used: 160, limit: 200, graceLimit: 220 },
    ]);
    await incrementUsage(t, "orders", 60);
    expect((await getPlanNotices(t))[0]).toMatchObject({ kind: "usage", metric: "orders", state: "exceeded" });
  });

  it("does not nag about WhatsApp messages on a plan that has none", async () => {
    // Free: 0 messages a month, which would read as permanently "exceeded".
    const notices = await getPlanNotices(await tenantOn("basic"));
    expect(notices.filter((n) => n.kind === "usage" && n.metric === "messages")).toEqual([]);
  });
});
