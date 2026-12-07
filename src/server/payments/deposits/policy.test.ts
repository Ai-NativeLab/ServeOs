import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { depositPolicies } from "./schema";
import { getDepositPolicy, saveDepositPolicy, DepositPolicyInvalidError } from "./policy";

async function makeTenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, email: `${slug}@example.com`, name: slug, status: "active" }).returning();
  return { tenantId: t.id, userId: u.id };
}

const valid = { enabled: true, percent: 20, minOrderTotal: null, appliesToPickup: true, appliesToDelivery: true };

async function audits(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
}

describe("deposit policy", () => {
  it("has no policy until one is saved — no store takes a deposit by default", async () => {
    const a = await makeTenant("dep-none");
    expect(await getDepositPolicy(a.tenantId)).toBeNull();
  });

  it("saves, reads back and audits the change with before and after", async () => {
    const a = await makeTenant("dep-save");
    await saveDepositPolicy({ tenantId: a.tenantId, userId: a.userId }, { ...valid, minOrderTotal: "500" });
    expect(await getDepositPolicy(a.tenantId)).toEqual({ ...valid, minOrderTotal: "500.00" });

    await saveDepositPolicy({ tenantId: a.tenantId, userId: a.userId }, { ...valid, percent: 30, appliesToPickup: false });
    expect(await getDepositPolicy(a.tenantId)).toEqual({ ...valid, percent: 30, appliesToPickup: false });

    const rows = (await audits(a.tenantId)).filter((e) => e.action === "payment.deposit_policy_updated");
    expect(rows).toHaveLength(2);
    expect(rows[1].actorUserId).toBe(a.userId);
    expect(rows[1].metadata).toMatchObject({
      before: { percent: 20, minOrderTotal: "500.00", appliesToPickup: true },
      after: { percent: 30, minOrderTotal: null, appliesToPickup: false },
    });
  });

  it("refuses a percent outside 1–99, a bad minimum and no fulfilment type, writing nothing", async () => {
    const a = await makeTenant("dep-invalid");
    const actor = { tenantId: a.tenantId, userId: a.userId };
    for (const bad of [
      { ...valid, percent: 0 }, { ...valid, percent: 100 }, { ...valid, percent: 12.5 },
      { ...valid, minOrderTotal: "-1" }, { ...valid, minOrderTotal: "10.555" }, { ...valid, minOrderTotal: "abc" },
      { ...valid, appliesToPickup: false, appliesToDelivery: false },
    ]) {
      await expect(saveDepositPolicy(actor, bad)).rejects.toBeInstanceOf(DepositPolicyInvalidError);
    }
    expect(await getDepositPolicy(a.tenantId)).toBeNull();
    expect((await audits(a.tenantId)).filter((e) => e.action === "payment.deposit_policy_updated")).toHaveLength(0);
  });

  it("is isolated per tenant and fails closed without app.tenant_id", async () => {
    const a = await makeTenant("dep-rls-a");
    const b = await makeTenant("dep-rls-b");
    await saveDepositPolicy({ tenantId: a.tenantId, userId: a.userId }, valid);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(depositPolicies))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(depositPolicies))).toHaveLength(0);
    expect(await db.select().from(depositPolicies)).toHaveLength(0);
    expect(await getDepositPolicy(b.tenantId)).toBeNull();
    await expect(withTenant(b.tenantId, (tx) => tx.insert(depositPolicies).values({ tenantId: a.tenantId, percent: 10 }))).rejects.toThrow();
  });
});
