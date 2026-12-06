import { describe, it, expect, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { loadUserRoleKeys } from "@/server/auth/current-user";
import { createStaff, type StaffRoleKey } from "@/server/auth/staff";
import { auditEvents } from "@/server/audit/schema";
import { inventoryItems, stockLedger } from "@/server/inventory/schema";
import { getCountSheet, listCountSummaries } from "@/server/inventory/read";
import { adjustStock, onHand, openCount } from "@/server/inventory/service";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "@/server/inventory/test-helpers";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { CountEntry } from "@/server/inventory/service";
import {
  startCountAction, saveCountAction, completeCountAction, reviewCountAction, recountLineAction,
  cancelCountAction, addNewItemsAction,
} from "./actions";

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

  const versionOf = async (tenantId: string, countId: string, itemId: string) =>
    (await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === itemId)!.version;

  it("refuses a save from a stale sheet and returns the colleague's figures for the screen to show", async () => {
    const { tenantId, kitchen, flour, eggs } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);
    const loaded = await versionOf(tenantId, countId, eggs);
    // A colleague counts the eggs after this page was loaded.
    expect(await saveCountAction(countId, [{ itemId: eggs, countedQty: 3, expectedVersion: loaded }])).toBeUndefined();

    const res = await saveCountAction(countId, [
      { itemId: flour, countedQty: 8, expectedVersion: 1 },
      { itemId: eggs, countedQty: null, expectedVersion: loaded }, // blank on the stale page
    ]);

    expect(res).toEqual({
      error: "Someone else changed Eggs while you were counting. Nothing was saved; their figures are now shown. Check them, then save again.",
      kind: "conflict",
      lines: [{ itemId: eggs, nameEn: "Eggs", systemQty: 4, countedQty: 3, version: 2, movementQty: 0, acknowledgedMovementQty: null }],
    });
    const rows = (await getCountSheet(tenantId, countId))!.rows;
    expect(rows.find((r) => r.itemId === eggs)).toMatchObject({ countedQty: 3 });
    expect(rows.find((r) => r.itemId === flour)).toMatchObject({ countedQty: null });
  });

  it("names the item when a quantity does not suit the unit it is counted in", async () => {
    const { tenantId, kitchen, flour, eggs } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);

    expect(await saveCountAction(countId, [{ itemId: eggs, countedQty: 2.5 }]))
      .toEqual({ error: "Eggs: this item is counted in whole units, so enter a whole number" });
    expect(await saveCountAction(countId, [{ itemId: flour, countedQty: 1.23456 }]))
      .toEqual({ error: "Flour: enter at most 3 decimal places" });
    expect(await saveCountAction(countId, [{ itemId: flour, countedQty: 5e9 }]))
      .toEqual({ error: "Flour: that quantity is larger than a count can record" });
    expect((await getCountSheet(tenantId, countId))!.totals.counted).toBe(0);
  });

  it("reviews what completing would post, then posts exactly the count that was reviewed", async () => {
    const { tenantId, kitchen, flour, eggs } = await seedKitchenAs("staff");
    await withTenant(tenantId, (tx) => tx.update(inventoryItems).set({ defaultUnitCost: "2.50" }).where(eq(inventoryItems.id, flour)));
    const countId = await startAndGetCountId(tenantId, kitchen);

    // The review saves what is still unsaved on the page and summarises the whole count.
    const reviewed = await reviewCountAction(countId, [
      { itemId: flour, countedQty: 8, expectedVersion: 1 }, { itemId: eggs, countedQty: 6, expectedVersion: 1 },
    ]);
    expect(reviewed).toMatchObject({
      review: { totals: { counted: 2, over: 1, under: 1, needsReview: 0, overValue: 0, underValue: -5, uncostedVarianceLines: 1 } },
    });
    const revision = (reviewed as { review: { revision: number } }).review.revision;

    // A colleague changes a line after the summary was shown: completing it would post something nobody confirmed.
    expect(await saveCountAction(countId, [{ itemId: eggs, countedQty: 1 }])).toBeUndefined();
    expect(await completeCountAction(countId, [], revision)).toEqual({
      error: "This count changed after you reviewed the summary. Review it again before completing.",
    });
    expect(await onHand(tenantId, eggs, kitchen)).toBe(4);

    const again = await reviewCountAction(countId, []);
    expect(await completeCountAction(countId, [], (again as { review: { revision: number } }).review.revision)).toBeUndefined();
    expect(await onHand(tenantId, flour, kitchen)).toBe(8);
    expect(await onHand(tenantId, eggs, kitchen)).toBe(1);
  });

  it("will not complete over stock that moved, until the line is recounted from the sheet", async () => {
    const { tenantId, kitchen, flour } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);
    await saveCountAction(countId, [{ itemId: flour, countedQty: 10 }]);
    await withTenant(tenantId, (tx) => adjustStock(tx, { tenantId, itemId: flour, locationId: kitchen, baseQty: -3, uom: "g", note: "sold" }));

    expect(await completeCountAction(countId, [])).toMatchObject({
      error: "Stock moved for Flour after the system figure was taken. Recount each one, or acknowledge the movement, before completing the count.",
      kind: "movement", lines: [{ itemId: flour, movementQty: -3 }],
    });
    expect(await onHand(tenantId, flour, kitchen)).toBe(7);

    expect(await recountLineAction(countId, flour, await versionOf(tenantId, countId, flour))).toBeUndefined();
    expect((await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === flour))
      .toMatchObject({ systemQty: 7, countedQty: null, movementQty: 0 });
    expect(await completeCountAction(countId, [{ itemId: flour, countedQty: 7 }])).toBeUndefined();
    expect(await onHand(tenantId, flour, kitchen)).toBe(7);
  });

  it("cancels a count from the dashboard: nothing posted, audited against whoever cancelled", async () => {
    const { tenantId, kitchen, flour, userId } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);
    await saveCountAction(countId, [{ itemId: flour, countedQty: 2 }]);

    expect(await cancelCountAction(countId)).toBeUndefined();

    expect(await listCountSummaries(tenantId)).toMatchObject([{ id: countId, status: "cancelled", cancelledByUserId: userId }]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(10);
    const [event] = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "inventory.count.cancelled")));
    expect(event).toMatchObject({ actorUserId: userId, entityId: countId });
    expect(await cancelCountAction(countId)).toEqual({ error: "This count was cancelled" });
    expect(await saveCountAction(countId, [{ itemId: flour, countedQty: 1 }])).toEqual({ error: "This count was cancelled" });
    // The location is free again.
    expect(await startAndGetCountId(tenantId, kitchen)).not.toBe(countId);
  });

  it("adds items created since the count started when asked to", async () => {
    const { tenantId, kitchen } = await seedKitchenAs("staff");
    const countId = await startAndGetCountId(tenantId, kitchen);
    await seedItem(tenantId, { nameEn: "Sugar", baseUom: "g" });

    expect(await addNewItemsAction(countId)).toBeUndefined();

    expect((await getCountSheet(tenantId, countId))!.rows.map((r) => r.nameEn)).toEqual(["Eggs", "Flour", "Sugar"]);
  });

  it("turns away someone without inventory:count from every other count action too", async () => {
    const { tenantId, branchId, kitchen, flour } = await seedKitchenAs("pharmacist", "pharmacy");
    const denied = { digest: expect.stringContaining("/dashboard/denied?permission=inventory%3Acount") };
    const count = await withTenant(tenantId, (tx) => openCount(tx, { tenantId, branchId, locationId: kitchen }));

    await expect(cancelCountAction(count.id)).rejects.toMatchObject(denied);
    await expect(recountLineAction(count.id, flour, 1)).rejects.toMatchObject(denied);
    await expect(reviewCountAction(count.id, [])).rejects.toMatchObject(denied);
    await expect(addNewItemsAction(count.id)).rejects.toMatchObject(denied);
    expect(await listCountSummaries(tenantId)).toMatchObject([{ status: "open" }]);
  });
});
