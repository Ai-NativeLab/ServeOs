import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { branches } from "@/server/branches/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription";
import { isBranchOrderableAt } from "@/server/branches/slots";
import { VERTICAL_IDS, getCapabilities, type VerticalId } from "@/server/verticals";
import { registerTenant } from "./service";

// Read under the tenant's RLS context: a bare query sees no rows at all as the
// non-superuser test role, which would make the "no branch" case pass vacuously.
const branchesOf = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(branches).where(eq(branches.tenantId, tenantId)));

const register = (vertical: VerticalId, slug: string) =>
  registerTenant({
    restaurantName: "Nile Threads", slug, country: "EG", ownerName: "Mona",
    email: `${slug}@example.com`, password: "correcthorse", vertical,
  });

describe("registerTenant — implicit branch (S1)", () => {
  it("gives an online store exactly one branch: named after the store, no hours, accepting orders", async () => {
    await seedDefaultPlans();
    const { tenantId } = await register("online_store", "nile-threads");

    const rows = await branchesOf(tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Nile Threads", address: null, isActive: true, acceptingOrders: true, openingHours: [] });
  });

  it("that branch is open at any hour, so the store never needs opening hours", async () => {
    await seedDefaultPlans();
    const { tenantId } = await register("online_store", "always-open");
    const [b] = await branchesOf(tenantId);
    for (const at of ["2026-12-08T02:30:00Z", "2026-12-11T12:00:00Z", "2026-12-12T22:59:00Z"]) {
      expect(isBranchOrderableAt(b, "Africa/Cairo", new Date(at)), at).toBe(true);
    }
  });

  it("audits the implicit branch in the registration transaction", async () => {
    await seedDefaultPlans();
    const { tenantId } = await register("online_store", "audited-store");
    const events = await withTenant(tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, "branch.created"))));
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toMatchObject({ implicit: true });
  });

  it("creates no branch for a vertical with premises — those set up their own", async () => {
    await seedDefaultPlans();
    const withPremises = VERTICAL_IDS.filter((v) => getCapabilities(v).premises);
    expect(withPremises).toEqual(["restaurant", "retail", "pharmacy", "timber"]);
    for (const v of withPremises) {
      const { tenantId } = await register(v, `premises-${v}`);
      expect(await branchesOf(tenantId), v).toHaveLength(0);
    }
    // Not vacuous: the same read does see the branch an online store gets.
    const { tenantId: store } = await register("online_store", "control-store");
    expect(await branchesOf(store)).toHaveLength(1);
  });
});
