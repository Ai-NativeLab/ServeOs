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
import { createBranch, deleteBranch } from "@/server/branches/service";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { auditEvents } from "@/server/audit/schema";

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
import { listActingBranches } from "@/server/purchasing/acting-branches";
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

  // Review of #158: the actor was always the tenant's FIRST branch, and the
  // check above refuses every other branch's location — so a second branch
  // could have no reorder rules at all. The form now says which branch the
  // rule is for; the location must be one of that branch's.
  it("lets an owner create and edit a rule for another branch by choosing that branch", async () => {
    const { tenantId, branchId, supplierId, itemId } = await seed();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");

    expect(await upsertReorderRuleAction({
      branchId: second.id, itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
    })).toEqual({ success: true });
    // …and edit it.
    expect(await upsertReorderRuleAction({
      branchId: second.id, itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 30, preferredSupplierId: supplierId,
    })).toEqual({ success: true });

    const rules = await withTenant(tenantId, (tx) => tx.select().from(reorderRules));
    expect(rules.map((r) => [r.locationId, Number(r.reorderQty)])).toEqual([[theirKitchen, 30]]);
    // Attributed to the branch the rule is for, not to the tenant's first.
    const audit = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "reorder_rule.updated")));
    expect(audit.map((a) => a.branchId)).toEqual([second.id, second.id]);

    // The sweep then drafts for that branch, into that shelf.
    expect(await runReorderCheckAction()).toEqual({ success: true, triggered: 1, draftsCreated: 1 });
    const [po] = await withTenant(tenantId, (tx) => tx.select().from(purchaseOrders));
    expect(po).toMatchObject({ branchId: second.id, locationId: theirKitchen, total: "375.00" });
    expect(po!.branchId).not.toBe(branchId);
  });

  it("refuses a location that is not in the chosen branch, either way round", async () => {
    const { tenantId, branchId, supplierId, itemId, kitchen } = await seed();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");

    for (const [chosen, locationId] of [[branchId, theirKitchen], [second.id, kitchen]]) {
      const res = await upsertReorderRuleAction({
        branchId: chosen, itemId, locationId, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
      });
      expect(res).toHaveProperty("error");
    }
    expect(await withTenant(tenantId, (tx) => tx.select().from(reorderRules))).toHaveLength(0);
  });

  it("refuses a branch the actor may not act for: a deactivated one, or another tenant's", async () => {
    const { tenantId, supplierId, itemId } = await seed();
    const closed = await createBranch(tenantId, { name: "Closed" });
    const closedKitchen = await seedLocation(tenantId, closed.id, "kitchen");
    await deleteBranch(tenantId, closed.id); // deactivates

    const [other] = await db.insert(tenants).values({
      slug: `other-${crypto.randomUUID().slice(0, 8)}`, name: "Other", country: "EG", vertical: "restaurant",
    }).returning();
    const [foreign] = await withTenant(other.id, (tx) =>
      tx.insert(branches).values({ tenantId: other.id, name: "Theirs" }).returning());
    const foreignKitchen = await seedLocation(other.id, foreign.id, "kitchen");

    for (const [chosen, locationId] of [[closed.id, closedKitchen], [foreign.id, foreignKitchen]]) {
      const res = await upsertReorderRuleAction({
        branchId: chosen, itemId, locationId, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
      });
      expect(res).toHaveProperty("error");
    }
    expect(await withTenant(tenantId, (tx) => tx.select().from(reorderRules))).toHaveLength(0);
    expect(await withTenant(other.id, (tx) => tx.select().from(reorderRules))).toHaveLength(0);
  });

  it("gives a manager the same choice, and a role without purchasing none", async () => {
    const { tenantId, supplierId, itemId } = await seed();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");
    const rule = { branchId: second.id, itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId };

    currentUser = { ...currentUser!, roleKeys: ["manager"] };
    expect(await upsertReorderRuleAction(rule)).toEqual({ success: true });
    expect(await listActingBranches(tenantId, ["manager"])).toHaveLength(2);
    expect(await listActingBranches(tenantId, ["staff"])).toEqual([]);
  });
});

