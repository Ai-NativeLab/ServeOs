import { describe, it, expect, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { loadUserRoleKeys } from "@/server/auth/current-user";
import { createStaff, type StaffRoleKey } from "@/server/auth/staff";
import { auditEvents } from "@/server/audit/schema";
import { stockLedger } from "@/server/inventory/schema";
import { getCountSheet, listCountSummaries } from "@/server/inventory/read";
import { onHand, openCount } from "@/server/inventory/service";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "@/server/inventory/test-helpers";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { CountEntry } from "@/server/inventory/service";
import { startCountAction, saveCountAction, completeCountAction } from "./actions";

// Only the session is faked. Role keys come from the database and the
// permission gate runs for real, so these exercise inventory:count itself.
let signedIn: DashboardContext | null = null;

vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!signedIn) throw new Error("No signed-in user set");
    return signedIn;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));

let n = 0;
/** A stocked kitchen (10 g flour, 4 eggs) and someone signed in with the given role. */
async function seedKitchenAs(roleKey: StaffRoleKey, vertical: "restaurant" | "pharmacy" = "restaurant") {
  const { tenantId, branchId } = await seedInventoryTenant(vertical);
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  const eggs = await seedItem(tenantId, { nameEn: "Eggs", baseUom: "each" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 4, uom: "each" });

  const member = await createStaff(tenantId, {
    name: "Counter", email: `counter-${n++}@x.com`, password: "pass1234", roleKey,
  });
  const [user] = await db.select().from(users).where(eq(users.id, member.id)).limit(1);
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  signedIn = { user, tenantId, tenant, roleKeys: await loadUserRoleKeys(user.id) };
  return { tenantId, branchId, kitchen, flour, eggs, userId: user.id };
}

const locationForm = (locationId: string) => {
  const fd = new FormData();
  fd.append("locationId", locationId);
  return fd;
};

/** startCountAction ends in redirect(), which Next signals by throwing. */
async function startAndGetCountId(tenantId: string, locationId: string): Promise<string> {
  await expect(startCountAction(locationForm(locationId))).rejects.toMatchObject({
    digest: expect.stringContaining("/dashboard/inventory/counts/"),
  });
  const [count] = await listCountSummaries(tenantId);
  return count.id;
}

describe("dashboard stock count", () => {
  it("a staff member starts a count, saves progress, completes it, and the ledger shows the adjustments", async () => {
    const { tenantId, kitchen, flour, eggs, userId } = await seedKitchenAs("staff");

    const countId = await startAndGetCountId(tenantId, kitchen);

    expect(await saveCountAction(countId, [{ itemId: flour, countedQty: 7.5 }, { itemId: eggs, countedQty: null }]))
      .toBeUndefined();
    expect((await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === flour))
      .toMatchObject({ systemQty: 10, countedQty: 7.5, varianceQty: -2.5 });
    expect(await onHand(tenantId, flour, kitchen)).toBe(10); // saving progress moves no stock

    expect(await completeCountAction(countId, [{ itemId: flour, countedQty: 7.5 }, { itemId: eggs, countedQty: 5 }]))
      .toBeUndefined();

    const posted = await withTenant(tenantId, (tx) => tx.select().from(stockLedger)
      .where(and(eq(stockLedger.refType, "stock_count"), eq(stockLedger.refId, countId))));
    expect(posted.map((r) => [r.itemId, r.type, Number(r.qty), r.byUserId]).sort()).toEqual(
      [[eggs, "count", 1, userId], [flour, "count", -2.5, userId]].sort(),
    );
    expect(await onHand(tenantId, flour, kitchen)).toBe(7.5);
    expect(await onHand(tenantId, eggs, kitchen)).toBe(5);
    expect(await listCountSummaries(tenantId)).toMatchObject([
      { id: countId, status: "committed", committedByUserId: userId, countedLines: 2, varianceLines: 2 },
    ]);
    const [commit] = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "inventory.count.commit")));
    expect(commit).toMatchObject({ actorUserId: userId, entityId: countId });
  });

  it("turns away someone without inventory:count before anything is started, saved or posted", async () => {
    // A pharmacist works the shop floor but holds no inventory permission at all.
    const { tenantId, branchId, kitchen, flour } = await seedKitchenAs("pharmacist", "pharmacy");
    const denied = { digest: expect.stringContaining("/dashboard/denied?permission=inventory%3Acount") };

    await expect(startCountAction(locationForm(kitchen))).rejects.toMatchObject(denied);
    expect(await listCountSummaries(tenantId)).toHaveLength(0);

    // Even against a count someone else legitimately opened.
    const count = await withTenant(tenantId, (tx) => openCount(tx, { tenantId, branchId, locationId: kitchen }));
    const sheet = [{ itemId: flour, countedQty: 1 }];
    await expect(saveCountAction(count.id, sheet)).rejects.toMatchObject(denied);
    await expect(completeCountAction(count.id, sheet)).rejects.toMatchObject(denied);

    expect(await onHand(tenantId, flour, kitchen)).toBe(10);
    expect(await listCountSummaries(tenantId)).toMatchObject([{ status: "open", countedLines: 0 }]);
  });

  it("answers a hand-built post with a message, not a crash", async () => {
    const { tenantId, kitchen, flour } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);
    const unreadable = { error: "That count sheet could not be read. Reload the page and try again." };

    // A server action is a public POST endpoint: its arguments are whatever was sent.
    for (const junk of [
      "not-an-array", [{ itemId: "not-a-uuid", countedQty: 1 }], [{ itemId: flour, countedQty: "7" }], [null], [{ itemId: flour }],
    ]) {
      expect(await saveCountAction(countId, junk as unknown as CountEntry[]), JSON.stringify(junk)).toEqual(unreadable);
      expect(await completeCountAction(countId, junk as unknown as CountEntry[]), JSON.stringify(junk)).toEqual(unreadable);
    }
    expect(await saveCountAction("not-a-uuid", [{ itemId: flour, countedQty: 1 }])).toEqual({ error: "Stock count not found" });
    expect(await startCountAction(locationForm("not-a-uuid"))).toEqual({ error: "Choose the storage location to count" });

    expect(await completeCountAction(countId, [{ itemId: flour, countedQty: null }]))
      .toEqual({ error: "Enter at least one counted quantity before completing the count" });
    expect(await saveCountAction(countId, [{ itemId: flour, countedQty: -2 }]))
      .toEqual({ error: "Counted quantities must be numbers of zero or more" });
    expect(await listCountSummaries(tenantId)).toMatchObject([{ id: countId, status: "open", countedLines: 0 }]);
  });
});
