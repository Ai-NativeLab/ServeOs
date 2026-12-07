import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { loadUserRoleKeys } from "@/server/auth/current-user";
import { createStaff, type StaffRoleKey } from "@/server/auth/staff";
import { auditEvents } from "@/server/audit/schema";
import { inventoryItems, stockCountLines, stockLedger } from "@/server/inventory/schema";
import { getCountSheet, listCountSummaries } from "@/server/inventory/read";
import { adjustStock, onHand } from "@/server/inventory/service";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "@/server/inventory/test-helpers";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { POST as openRoute } from "./route";
import { POST as linesRoute } from "./[id]/lines/route";
import { POST as commitRoute } from "./[id]/commit/route";
import { POST as cancelRoute } from "./[id]/cancel/route";

// Only the session is faked; role keys come from the database and the
// inventory permission gate runs for real.
let signedIn: DashboardContext | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!signedIn) throw new Error("No signed-in user set");
    return signedIn;
  },
}));

let n = 0;
async function signInAs(tenantId: string, roleKey: StaffRoleKey) {
  const member = await createStaff(tenantId, { name: "Counter", email: `api-counter-${n++}@x.com`, password: "pass1234", roleKey });
  const [user] = await db.select().from(users).where(eq(users.id, member.id)).limit(1);
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  signedIn = { user, tenantId, tenant, roleKeys: await loadUserRoleKeys(user.id) };
  return user.id;
}

/** A stocked kitchen (10 g flour, 4 eggs) with a staff member signed in. */
async function seedKitchen(roleKey: StaffRoleKey = "staff", vertical: "restaurant" | "pharmacy" = "restaurant") {
  const { tenantId, branchId } = await seedInventoryTenant(vertical);
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  const eggs = await seedItem(tenantId, { nameEn: "Eggs", baseUom: "each" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 4, uom: "each" });
  const userId = await signInAs(tenantId, roleKey);
  return { tenantId, branchId, kitchen, flour, eggs, userId };
}

const post = (body: unknown) => new NextRequest("http://localhost/api/inventory/counts", {
  method: "POST", headers: { "content-type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const UNKNOWN = "11111111-1111-4111-8111-111111111111";

async function openCount(k: { branchId: string; kitchen: string }) {
  const res = await openRoute(post({ branchId: k.branchId, locationId: k.kitchen }));
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}

describe("stock counts API", () => {
  it("opens a count once per location: a second open resumes the first", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);

    const again = await openRoute(post({ branchId: k.branchId, locationId: k.kitchen }));

    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: countId, status: "open", resumed: true });
    expect(await listCountSummaries(k.tenantId)).toHaveLength(1);
  });

  it("audits figures sent with the request that opens a count, like any other save to the sheet", async () => {
    const k = await seedKitchen();

    const res = await openRoute(post({ branchId: k.branchId, locationId: k.kitchen, lines: [{ itemId: k.flour, countedQty: 8 }] }));

    expect(res.status).toBe(201);
    const countId = (await res.json()).id as string;
    const [event] = await withTenant(k.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "inventory.count.saved"), eq(auditEvents.entityId, countId))));
    expect(event).toMatchObject({ actorUserId: k.userId, metadata: { recorded: 1, recordedItemIds: [k.flour] } });
  });

  it("answers a malformed request with a 400, not a crash, and stores nothing", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);
    const line = (over: Record<string, unknown>) => ({ lines: [{ itemId: k.flour, countedQty: 1, ...over }] });

    for (const [label, body] of [
      ["negative quantity", line({ countedQty: -1 })],
      ["absurd quantity", line({ countedQty: 1e12 })],
      ["quantity as a string", line({ countedQty: "7" })],
      ["non-uuid item id", line({ itemId: "flour" })],
      ["more decimals than the unit allows", line({ countedQty: 1.2345 })],
      ["a fraction of a whole-unit item", { lines: [{ itemId: k.eggs, countedQty: 2.5 }] }],
      ["no lines", { lines: [] }],
      ["not json", "{not json"],
    ] as const) {
      const res = await linesRoute(post(body), at(countId));
      expect(res.status, label).toBe(400);
      expect((await res.json()).error, label).toEqual(expect.any(String));
    }
    expect((await openRoute(post({ branchId: "main", locationId: k.kitchen }))).status).toBe(400);
    expect((await openRoute(post({ branchId: k.branchId, locationId: "kitchen" }))).status).toBe(400);
    expect((await openRoute(post({ branchId: k.branchId, locationId: k.kitchen, lines: [{ itemId: k.flour, countedQty: -5 }] }))).status).toBe(400);

    expect((await getCountSheet(k.tenantId, countId))!.totals.counted).toBe(0);
  });

  it("answers a count id that names nothing with a 404", async () => {
    const k = await seedKitchen();
    const lines = { lines: [{ itemId: k.flour, countedQty: 1 }] };

    for (const id of ["not-a-uuid", UNKNOWN]) {
      expect((await linesRoute(post(lines), at(id))).status, id).toBe(404);
      expect((await commitRoute(post({}), at(id))).status, id).toBe(404);
      expect((await cancelRoute(post({}), at(id))).status, id).toBe(404);
    }
  });

  it("refuses a line naming another tenant's item, leaving the count completable and the item deletable", async () => {
    const mine = await seedKitchen();
    const theirs = await seedInventoryTenant();
    const theirItem = await seedItem(theirs.tenantId, { nameEn: "Their Saffron", baseUom: "g" });
    const countId = await openCount(mine);

    const res = await linesRoute(post({ lines: [{ itemId: mine.flour, countedQty: 8 }, { itemId: theirItem, countedQty: 3 }] }), at(countId));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "unknown_item" });
    const lines = await withTenant(mine.tenantId, (tx) => tx.select().from(stockCountLines).where(eq(stockCountLines.countId, countId)));
    expect(lines.some((l) => l.itemId === theirItem)).toBe(false);
    // The restricting foreign key has nothing to hold on to: the owner can delete their item.
    await withTenant(theirs.tenantId, (tx) => tx.delete(inventoryItems).where(eq(inventoryItems.id, theirItem)));
    // And the count still completes.
    expect((await linesRoute(post({ lines: [{ itemId: mine.flour, countedQty: 8 }] }), at(countId))).status).toBe(201);
    expect((await commitRoute(post({}), at(countId))).status).toBe(200);
    expect(await onHand(mine.tenantId, mine.flour, mine.kitchen)).toBe(8);
  });

  it("cancels an open count: audited, nothing posted, and the location is free to count again", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);
    await linesRoute(post({ lines: [{ itemId: k.flour, countedQty: 2 }] }), at(countId));

    const res = await cancelRoute(post({}), at(countId));

    expect(res.status).toBe(200);
    expect(await listCountSummaries(k.tenantId)).toMatchObject([
      { id: countId, status: "cancelled", cancelledByUserId: k.userId, cancelledAt: expect.any(Date), countedLines: 1 },
    ]);
    const posted = await withTenant(k.tenantId, (tx) => tx.select().from(stockLedger).where(eq(stockLedger.type, "count")));
    expect(posted).toEqual([]);
    expect(await onHand(k.tenantId, k.flour, k.kitchen)).toBe(10);
    const [event] = await withTenant(k.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "inventory.count.cancelled"), eq(auditEvents.entityId, countId))));
    expect(event).toMatchObject({ actorUserId: k.userId, metadata: { countedLines: 1 } });

    // A cancelled count is closed for good…
    expect((await cancelRoute(post({}), at(countId))).status).toBe(409);
    expect((await commitRoute(post({}), at(countId))).status).toBe(409);
    expect((await linesRoute(post({ lines: [{ itemId: k.flour, countedQty: 1 }] }), at(countId))).status).toBe(409);
    // …and the location takes a fresh one.
    const fresh = await openRoute(post({ branchId: k.branchId, locationId: k.kitchen }));
    expect(fresh.status).toBe(201);
    expect((await fresh.json()).id).not.toBe(countId);
  });

  it("turns away someone without inventory:count before anything is opened or cancelled", async () => {
    const k = await seedKitchen("staff", "pharmacy");
    const countId = await openCount(k);
    await signInAs(k.tenantId, "pharmacist");

    expect((await cancelRoute(post({}), at(countId))).status).toBe(403);
    expect((await openRoute(post({ branchId: k.branchId, locationId: k.kitchen }))).status).toBe(403);
    expect(await listCountSummaries(k.tenantId)).toMatchObject([{ id: countId, status: "open" }]);
  });

  it("refuses to commit over unreviewed stock movement, and commits once it is acknowledged", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);
    await linesRoute(post({ lines: [{ itemId: k.flour, countedQty: 10 }] }), at(countId));
    await withTenant(k.tenantId, (tx) => adjustStock(tx, {
      tenantId: k.tenantId, itemId: k.flour, locationId: k.kitchen, baseQty: -3, uom: "g", note: "sold",
    }));

    const refused = await commitRoute(post({}), at(countId));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "stock_count_movement", lines: [{ itemId: k.flour, systemQty: 10, countedQty: 10, movementQty: -3 }],
    });

    const done = await commitRoute(post({ acknowledgedMovements: [{ itemId: k.flour, movementQty: -3 }] }), at(countId));
    expect(done.status).toBe(200);
    expect(await onHand(k.tenantId, k.flour, k.kitchen)).toBe(7);
    // Committing twice is a conflict, not a second posting.
    expect((await commitRoute(post({}), at(countId))).status).toBe(409);
  });

  it("refuses a line saved against a stale version with a 409 carrying the current figure", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);
    await linesRoute(post({ lines: [{ itemId: k.eggs, countedQty: 3 }] }), at(countId));

    const res = await linesRoute(post({ lines: [{ itemId: k.eggs, countedQty: 1, expectedVersion: 1 }] }), at(countId));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "stock_count_conflict", lines: [{ itemId: k.eggs, countedQty: 3, version: 2 }] });
  });

  it("refuses to commit a count nobody has counted anything on; cancelling is the way out", async () => {
    const k = await seedKitchen();
    const countId = await openCount(k);

    const res = await commitRoute(post({}), at(countId));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "nothing_counted" });
    expect((await cancelRoute(post({}), at(countId))).status).toBe(200);
  });
});
