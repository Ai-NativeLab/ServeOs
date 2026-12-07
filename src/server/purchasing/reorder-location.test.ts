import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { createBranch, deleteBranch } from "@/server/branches/service";
import { seedInventoryTenant, seedItem, seedLocation } from "@/server/inventory/test-helpers";
import { inventoryLots } from "@/server/inventory/schema";
import { purchaseOrders, purchaseOrderLines } from "./schema";
import type { PurchasingActor } from "./suppliers";
import { createSupplier, upsertSupplierItem } from "./suppliers";
import { reorderRules } from "./reorder-schema";
import { upsertReorderRule, checkReorder, listReorderRules, listReorderLocationChoices } from "./reorder";
import { createDraftPo, cancelPurchaseOrder } from "./service";
import { sendPurchaseOrder } from "./send";
import { postReceipt } from "./receiving";
import { InvalidPoInputError } from "./errors";

/**
 * #158 — a reorder rule watches one (item, location), but every receipt was
 * credited to the branch's Back of House. A rule on any other location never
 * saw its stock arrive, so once the debounce expired and the previous PO was no
 * longer an open draft, the sweep drafted the same purchase again — every 24
 * hours, forever.
 */

async function seedActor(tenantId: string, branchId: string): Promise<PurchasingActor> {
  const [user] = await db.insert(users).values({
    tenantId, name: "Owner", email: `own-${crypto.randomUUID().slice(0, 8)}@x.com`, status: "active",
  }).returning({ id: users.id });
  return { tenantId, branchId, actorUserId: user.id, vertical: "restaurant" as const };
}

/** A supplier that can be emailed, an item it prices, and nothing on any shelf. */
async function seedContext() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const actor = await seedActor(tenantId, branchId);
  const supplierId = await createSupplier(actor, { name: "Cairo Fresh", email: "orders@cairofresh.example" });
  const itemId = await seedItem(tenantId, { nameEn: "Tomatoes", baseUom: "kg" });
  await upsertSupplierItem(actor, { supplierId, itemId, lastUnitCost: 12.5 });
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const backOfHouse = await seedLocation(tenantId, branchId, "back_of_house");
  return { tenantId, branchId, actor, supplierId, itemId, kitchen, backOfHouse };
}

const allPos = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.select().from(purchaseOrders).orderBy(purchaseOrders.poNumber));

/** On-hand per location for one item, summed from the lots — the same source the sweep reads. */
async function onHand(tenantId: string, itemId: string): Promise<Record<string, number>> {
  const lots = await withTenant(tenantId, (tx) => tx.select().from(inventoryLots).where(eq(inventoryLots.itemId, itemId)));
  const byLocation: Record<string, number> = {};
  for (const lot of lots) byLocation[lot.locationId] = (byLocation[lot.locationId] ?? 0) + Number(lot.qtyRemaining);
  return byLocation;
}

/** The debounce window has passed: every rule was last alerted 25 hours ago. */
const aDayLater = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.update(reorderRules).set({ lastAlertedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) }));

/** Receives every line of a PO in full, or `qty` of each when given. */
async function receive(actor: PurchasingActor, poId: string, qty?: number) {
  const lines = await withTenant(actor.tenantId, (tx) =>
    tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, poId)));
  return postReceipt(actor, poId, {
    lines: lines.map((l) => ({ poLineId: l.id, receivedQty: qty ?? Number(l.qtyOrdered), uom: l.uom as "kg" })),
  });
}

describe("a reorder rule off Back of House is fulfilled where it watches (#158)", () => {
  it("draft → send → receive in full, then the next sweep drafts nothing", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen, backOfHouse } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });

    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
    const [po] = await allPos(tenantId);
    await sendPurchaseOrder(actor, po!.id);
    expect((await receive(actor, po!.id)).status).toBe("received");

    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 0, draftsCreated: 0 });
    expect(await allPos(tenantId)).toHaveLength(1);

    // Because the 20 kg are on the shelf the rule watches — not in Back of House.
    expect(await onHand(tenantId, itemId)).toEqual({ [kitchen]: 20 });
    expect((await onHand(tenantId, itemId))[backOfHouse]).toBeUndefined();
  });

  it("does not draft a second PO while the first is sent and still on its way", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });
    await checkReorder(actor);
    const [po] = await allPos(tenantId);
    await sendPurchaseOrder(actor, po!.id);

    // A day passes; the van has not arrived. The shelf is still empty, so the
    // rule still alerts — but the replenishment is already on order.
    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 0 });
    expect(await allPos(tenantId)).toHaveLength(1);
  });

  it("is released when the sent PO is cancelled", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });
    await checkReorder(actor);
    const [po] = await allPos(tenantId);
    await sendPurchaseOrder(actor, po!.id);
    await cancelPurchaseOrder(actor, po!.id);

    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
  });

  // Review of #158: a part-delivered PO's remainder IS on order. Leaving it out
  // meant a short delivery (3 of 20) drafted another 20 the next day while 17
  // were still on their way.
  it("counts what a part-delivered PO still owes as on order — 3 of 20 arrived, nothing more is drafted", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });
    await checkReorder(actor);
    const [po] = await allPos(tenantId);
    await sendPurchaseOrder(actor, po!.id);
    expect((await receive(actor, po!.id, 3)).status).toBe("partially_received");
    expect(await onHand(tenantId, itemId)).toEqual({ [kitchen]: 3 });

    // Still under its point, so it still alerts — but 3 on the shelf plus 17
    // on their way is well above it.
    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 0 });
    expect(await allPos(tenantId)).toHaveLength(1);
  });

  it("does not draft again while the shelf plus what is still owed is above the point", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 15, reorderQty: 20, preferredSupplierId: supplierId });
    await checkReorder(actor);
    const [po] = await allPos(tenantId);
    await sendPurchaseOrder(actor, po!.id);
    expect((await receive(actor, po!.id, 8)).status).toBe("partially_received");
    expect(await onHand(tenantId, itemId)).toEqual({ [kitchen]: 8 });

    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 0 });
    expect(await allPos(tenantId)).toHaveLength(1);
  });

  it("reorders only the shortfall beyond what is on order", async () => {
    const { tenantId, actor, supplierId, itemId, kitchen } = await seedContext();
    await upsertReorderRule(actor, { itemId, locationId: kitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });
    await checkReorder(actor);
    const [first] = await allPos(tenantId);
    await sendPurchaseOrder(actor, first!.id);
    await receive(actor, first!.id, 18); // 2 kg still owed
    // The kitchen uses all 18.
    await withTenant(tenantId, (tx) => tx.update(inventoryLots).set({ qtyRemaining: "0" }).where(eq(inventoryLots.itemId, itemId)));

    // Empty shelf + 2 on order = 2, at or below the point of 5: reorder — but
    // only the 18 that the 2 still coming do not cover.
    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
    const pos = await allPos(tenantId);
    expect(pos.map((p) => p.status)).toEqual(["partially_received", "draft"]);
    const lines = await withTenant(tenantId, (tx) =>
      tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, pos[1]!.id)));
    expect(lines.map((l) => [l.itemId, Number(l.qtyOrdered)])).toEqual([[itemId, 18]]);
    expect(pos[1]!.total).toBe("225.00"); // 18 × 12.50
  });

  it("measures a sent PO by its quantity too: a small one on its way leaves the rest to be drafted", async () => {
    const { tenantId, branchId, actor, supplierId, itemId, backOfHouse } = await seedContext();
    // The buyer's own order for 4 kg, by hand, already sent.
    const { poId } = await createDraftPo(actor, {
      supplierId, branchId, lines: [{ itemId, qtyOrdered: 4, uom: "kg", unitCost: 12.5 }],
    });
    await sendPurchaseOrder(actor, poId);
    await upsertReorderRule(actor, { itemId, locationId: backOfHouse, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });

    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
    const pos = await allPos(tenantId);
    const lines = await withTenant(tenantId, (tx) =>
      tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, pos[1]!.id)));
    expect(lines.map((l) => Number(l.qtyOrdered))).toEqual([16]);
  });

  it("compares in the item's base unit: 4,000 g on order is 4 kg of a 20 kg rule", async () => {
    const { tenantId, branchId, actor, supplierId, itemId, backOfHouse } = await seedContext();
    const { poId } = await createDraftPo(actor, {
      supplierId, branchId, lines: [{ itemId, qtyOrdered: 4000, uom: "g", unitCost: 0.0125 }],
    });
    await sendPurchaseOrder(actor, poId);
    await upsertReorderRule(actor, { itemId, locationId: backOfHouse, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });

    // Read as 4000 of the base unit it would cover the rule a hundred times over.
    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
    const pos = await allPos(tenantId);
    const lines = await withTenant(tenantId, (tx) =>
      tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.poId, pos[1]!.id)));
    expect(lines.map((l) => [Number(l.qtyOrdered), l.uom])).toEqual([[16, "kg"]]);
  });

  it("drafts one PO per receiving location, and each is credited to its own shelf", async () => {
    const { tenantId, branchId, actor, supplierId, itemId, kitchen } = await seedContext();
    const retail = await seedLocation(tenantId, branchId, "retail");
    for (const locationId of [kitchen, retail]) {
      await upsertReorderRule(actor, { itemId, locationId, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });
    }

    expect(await checkReorder(actor)).toEqual({ triggered: 2, draftsCreated: 2 });
    for (const po of await allPos(tenantId)) {
      await sendPurchaseOrder(actor, po.id);
      await receive(actor, po.id);
    }
    expect(await onHand(tenantId, itemId)).toEqual({ [kitchen]: 20, [retail]: 20 });

    await aDayLater(tenantId);
    expect(await checkReorder(actor)).toEqual({ triggered: 0, draftsCreated: 0 });
  });

  it("still receives a hand-drafted PO into Back of House", async () => {
    const { tenantId, branchId, actor, supplierId, itemId, backOfHouse } = await seedContext();
    const { poId } = await createDraftPo(actor, {
      supplierId, branchId, lines: [{ itemId, qtyOrdered: 7, uom: "kg", unitCost: 12.5 }],
    });
    await sendPurchaseOrder(actor, poId);
    await receive(actor, poId);
    expect(await onHand(tenantId, itemId)).toEqual({ [backOfHouse]: 7 });
  });

  it("merges a Back-of-House rule into the buyer's own open draft for that supplier, as before", async () => {
    const { tenantId, branchId, actor, supplierId, itemId, backOfHouse } = await seedContext();
    const other = await seedItem(tenantId, { nameEn: "Onions", baseUom: "kg" });
    await createDraftPo(actor, { supplierId, branchId, lines: [{ itemId: other, qtyOrdered: 3, uom: "kg", unitCost: 4 }] });
    await upsertReorderRule(actor, { itemId, locationId: backOfHouse, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId });

    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 0 });
    const pos = await allPos(tenantId);
    expect(pos).toHaveLength(1);
    const lines = await withTenant(tenantId, (tx) => tx.select().from(purchaseOrderLines));
    expect(lines.map((l) => l.itemId).sort()).toEqual([itemId, other].sort());
  });
});

describe("a reorder rule belongs to the branch its location is in (#158)", () => {
  it("refuses a rule on another branch's location", async () => {
    const { tenantId, actor, supplierId, itemId } = await seedContext();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");

    await expect(upsertReorderRule(actor, {
      itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
    })).rejects.toBeInstanceOf(InvalidPoInputError);
    expect(await withTenant(tenantId, (tx) => tx.select().from(reorderRules))).toHaveLength(0);
  });

  it("drafts a rule that already sits on another branch's location for THAT branch, and receives it there", async () => {
    const { tenantId, branchId, actor, supplierId, itemId } = await seedContext();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");
    // Written before the rule above existed: straight into the table.
    await withTenant(tenantId, (tx) => tx.insert(reorderRules).values({
      tenantId, itemId, locationId: theirKitchen, reorderPoint: "5", reorderQty: "20", preferredSupplierId: supplierId,
    }));

    expect(await checkReorder(actor)).toEqual({ triggered: 1, draftsCreated: 1 });
    const [po] = await allPos(tenantId);
    expect(po!.branchId).toBe(second.id);
    expect(po!.branchId).not.toBe(branchId);

    await sendPurchaseOrder(actor, po!.id);
    await receive(actor, po!.id);
    expect(await onHand(tenantId, itemId)).toEqual({ [theirKitchen]: 20 });
  });
});

describe("the branches and locations a reorder rule may be put on (#158)", () => {
  it("groups each branch's active locations under that branch, so two Kitchens are told apart", async () => {
    const { tenantId, branchId, kitchen, backOfHouse } = await seedContext();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");
    const closed = await createBranch(tenantId, { name: "Closed" });
    await seedLocation(tenantId, closed.id, "kitchen");
    await deleteBranch(tenantId, closed.id);

    const choices = await listReorderLocationChoices(tenantId, ["owner"]);
    expect(choices.map((b) => b.id)).toEqual([branchId, second.id]);
    expect(choices[0]!.locations.map((l) => l.id).sort()).toEqual([kitchen, backOfHouse].sort());
    expect(choices[1]).toMatchObject({ name: "Second", locations: [{ id: theirKitchen }] });
    expect(await listReorderLocationChoices(tenantId, ["staff"])).toEqual([]);
  });

  it("names the branch beside the location in the rules list", async () => {
    const { tenantId, actor, supplierId, itemId } = await seedContext();
    const second = await createBranch(tenantId, { name: "Second" });
    const theirKitchen = await seedLocation(tenantId, second.id, "kitchen");
    await upsertReorderRule({ ...actor, branchId: second.id }, {
      itemId, locationId: theirKitchen, reorderPoint: 5, reorderQty: 20, preferredSupplierId: supplierId,
    });
    expect(await listReorderRules(tenantId)).toMatchObject([{ locationId: theirKitchen, branchId: second.id, branchName: "Second" }]);
  });
});

