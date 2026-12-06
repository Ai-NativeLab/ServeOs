import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { seedInventoryTenant, seedItem, seedLocation } from "@/server/inventory/test-helpers";
import { inventoryLots } from "@/server/inventory/schema";
import { purchaseOrders, purchaseOrderLines } from "@/server/purchasing/schema";
import { reorderRules } from "@/server/purchasing/reorder-schema";
import { createSupplier, upsertSupplierItem } from "@/server/purchasing/suppliers";
import { createBranch } from "@/server/branches/service";

/**
 * The sweep creates purchase orders on its own, and until #158 its action —
 * the "Run check now" button — had no coverage at all. This drives the whole
 * journey from the issue through the ACTIONS an operator's clicks call: add a
 * rule on the Kitchen, run the check, send, receive, run the check again.
 *
 * Only the session is stubbed; permission, actor resolution and services run.
 */

type Ctx = { tenantId: string; user: { id: string }; roleKeys: string[] };
let currentUser: Ctx | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!currentUser) throw new Error("no session");
    return currentUser;
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { upsertReorderRuleAction, runReorderCheckAction } from "./actions";
import { sendPoAction, postReceiptAction } from "../[id]/actions";

async function seed() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const [owner] = await db.insert(users).values({
    tenantId, name: "Owner", email: `own-${crypto.randomUUID().slice(0, 8)}@x.com`, status: "active",
  }).returning({ id: users.id });
  currentUser = { tenantId, user: { id: owner.id }, roleKeys: ["owner"] };
  const actor = { tenantId, branchId, actorUserId: owner.id, vertical: "restaurant" as const };
  const supplierId = await createSupplier(actor, { name: "Cairo Fresh", email: "orders@cairofresh.example" });
  const itemId = await seedItem(tenantId, { nameEn: "Tomatoes", baseUom: "kg" });
  await upsertSupplierItem(actor, { supplierId, itemId, lastUnitCost: 12.5 });
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  return { tenantId, branchId, supplierId, itemId, kitchen };
}

describe("reorder rule actions (#158)", () => {
  it("run check → send → receive in full → run check again drafts nothing", async () => {
    const { tenantId, supplierId, itemId, kitchen } = await seed();

    expect(await upsertReorderRuleAction({
      itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
    })).toEqual({ success: true });

    expect(await runReorderCheckAction()).toEqual({ success: true, triggered: 1, draftsCreated: 1 });
    const [po] = await withTenant(tenantId, (tx) => tx.select().from(purchaseOrders));
    expect(po).toMatchObject({ status: "draft", locationId: kitchen, total: "250.00" });

    expect(await sendPoAction(po!.id)).toEqual({ success: true });
    const [line] = await withTenant(tenantId, (tx) =>
      tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, po!.id)));
    expect(await postReceiptAction(po!.id, { lines: [{ poLineId: line!.id, receivedQty: 20, uom: "kg" }] }))
      .toMatchObject({ success: true, status: "received" });

    // The stock is on the shelf the rule watches.
    const lots = await withTenant(tenantId, (tx) => tx.select().from(inventoryLots).where(eq(inventoryLots.itemId, itemId)));
    expect(lots.map((l) => [l.locationId, Number(l.qtyRemaining)])).toEqual([[kitchen, 20]]);

    // Tomorrow: the debounce has expired and the PO is no longer a draft.
    await withTenant(tenantId, (tx) =>
      tx.update(reorderRules).set({ lastAlertedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }));
    expect(await runReorderCheckAction()).toEqual({ success: true, triggered: 0, draftsCreated: 0 });
    expect(await withTenant(tenantId, (tx) => tx.select().from(purchaseOrders))).toHaveLength(1);
  });

  it("refuses a rule on another branch's location with a message, and saves nothing", async () => {
    const { tenantId, supplierId, itemId } = await seed();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");

    const res = await upsertReorderRuleAction({
      itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
    });
    expect(res).toHaveProperty("error");
    expect(await withTenant(tenantId, (tx) => tx.select().from(reorderRules))).toHaveLength(0);
  });
});
