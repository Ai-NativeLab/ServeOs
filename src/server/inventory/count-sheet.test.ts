import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { getCountSheet, listCountSummaries } from "./read";
import { eq, and } from "drizzle-orm";
import { openCount, saveCountEntries, adjustStock, completeCount, onHand, startCount, addNewItemsToCount } from "./service";
import { stockLedger, inventoryItems } from "./schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { StockCountInputError } from "./errors";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";

/** A kitchen holding 10 g of flour and 4 of an "each" item, with a count open on it. */
async function openKitchenCount() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  const eggs = await seedItem(tenantId, { nameEn: "Eggs", baseUom: "each" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 4, uom: "each" });
  const count = await withTenant(tenantId, (tx) => openCount(tx, { tenantId, branchId, locationId: kitchen }));
  return { tenantId, branchId, kitchen, flour, eggs, countId: count.id };
}

describe("stock count sheet", () => {
  it("lists every active item with what the system holds at the counted location, nothing counted yet", async () => {
    const { tenantId, branchId, flour, eggs, countId } = await openKitchenCount();
    // Stock of the same item elsewhere must not leak into this location's sheet.
    const back = await seedLocation(tenantId, branchId, "back_of_house");
    await stockLot(tenantId, { itemId: flour, locationId: back, baseQty: 500, uom: "g" });
    const napkins = await seedItem(tenantId, { nameEn: "Napkins", baseUom: "each" }); // never stocked here
    // Created after the count started, so it joins the sheet when it is added to the count.
    await withTenant(tenantId, (tx) => addNewItemsToCount(tx, tenantId, countId));

    const sheet = await getCountSheet(tenantId, countId);

    expect(sheet).toMatchObject({ count: { id: countId, status: "open" }, locationName: "Kitchen" });
    expect(sheet!.rows).toMatchObject([
      { itemId: eggs, nameEn: "Eggs", baseUom: "each", systemQty: 4, countedQty: null, varianceQty: null },
      { itemId: flour, nameEn: "Flour", baseUom: "g", systemQty: 10, countedQty: null, varianceQty: null },
      { itemId: napkins, nameEn: "Napkins", baseUom: "each", systemQty: 0, countedQty: null, varianceQty: null },
    ]);
  });

  it("saves counted quantities and shows each against the system figure with its variance", async () => {
    const { tenantId, flour, eggs, countId } = await openKitchenCount();

    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 7.5 },
    ]));

    const sheet = await getCountSheet(tenantId, countId);
    expect(sheet!.rows).toMatchObject([
      { itemId: eggs, nameEn: "Eggs", baseUom: "each", systemQty: 4, countedQty: null, varianceQty: null },
      { itemId: flour, nameEn: "Flour", baseUom: "g", systemQty: 10, countedQty: 7.5, varianceQty: -2.5 },
    ]);
  });

  it("keeps a line's original system figure when the sheet is saved again after stock has moved", async () => {
    const { tenantId, kitchen, flour, eggs, countId } = await openKitchenCount();
    // Flour counted at 8 while the system said 10: two grams are missing.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 8 }]));
    // A sale then takes 2 g off the books — the shelf now really holds 6.
    await withTenant(tenantId, (tx) => adjustStock(tx, {
      tenantId, itemId: flour, locationId: kitchen, baseQty: -2, uom: "g", note: "sold",
    }));

    // The counter moves on to the eggs and saves; the sheet posts flour again, unchanged.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 8 }, { itemId: eggs, countedQty: 4 },
    ]));

    const rows = (await getCountSheet(tenantId, countId))!.rows;
    // Re-measuring flour against today's 8 would report "no variance" and bury the loss.
    expect(rows.find((r) => r.itemId === flour)).toMatchObject({ systemQty: 10, countedQty: 8, varianceQty: -2 });
    expect(rows.find((r) => r.itemId === eggs)).toMatchObject({ systemQty: 4, countedQty: 4, varianceQty: 0 });
  });

  it("un-counts an item when its quantity is cleared, so it is not adjusted at completion", async () => {
    const { tenantId, flour, countId } = await openKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 1 }]));

    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: null }]));

    const rows = (await getCountSheet(tenantId, countId))!.rows;
    expect(rows.find((r) => r.itemId === flour)).toMatchObject({ systemQty: 10, countedQty: null, varianceQty: null });
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses a counted quantity of %s rather than writing it to the sheet", async (bad) => {
      const { tenantId, flour, eggs, countId } = await openKitchenCount();

      const save = withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
        { itemId: eggs, countedQty: 3 }, { itemId: flour, countedQty: bad },
      ]));

      await expect(save).rejects.toBeInstanceOf(StockCountInputError);
      await expect(save).rejects.toMatchObject({ code: "stock_count_input" });
      const rows = (await getCountSheet(tenantId, countId))!.rows;
      expect(rows.every((r) => r.countedQty === null)).toBe(true);
    });

  it("completing a count posts each variance to the ledger, closes the count and audits it", async () => {
    const { tenantId, kitchen, flour, eggs, countId } = await openKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 7.5 }]));

    // The sheet as it stands at the moment of completion: flour as saved, eggs just typed in.
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [
      { itemId: flour, countedQty: 7.5 }, { itemId: eggs, countedQty: 6 },
    ], null, { actorUserId: null, fingerprint: emptyFingerprint() }));

    const posted = await withTenant(tenantId, (tx) => tx.select().from(stockLedger)
      .where(and(eq(stockLedger.refType, "stock_count"), eq(stockLedger.refId, countId))));
    expect(posted.map((r) => [r.itemId, r.type, Number(r.qty)]).sort()).toEqual(
      [[eggs, "count", 2], [flour, "count", -2.5]].sort(),
    );
    expect(await onHand(tenantId, flour, kitchen)).toBe(7.5);
    expect(await onHand(tenantId, eggs, kitchen)).toBe(6);
    expect((await getCountSheet(tenantId, countId))!.count.status).toBe("committed");
    const audits = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "inventory.count.commit")));
    expect(audits).toMatchObject([{ entityId: countId, metadata: { lines: 2, varianceLines: 2 } }]);
  });

  it("refuses to complete a count nobody has counted anything on, and leaves it open", async () => {
    const { tenantId, flour, countId } = await openKitchenCount();

    const complete = withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [
      { itemId: flour, countedQty: null },
    ], null));

    await expect(complete).rejects.toMatchObject({ code: "stock_count_input", reason: "nothing_counted" });
    expect((await getCountSheet(tenantId, countId))!.count.status).toBe("open");
  });

  it("will not change or re-post a count that is already completed, and says why", async () => {
    const { tenantId, kitchen, flour, countId } = await openKitchenCount();
    const sheet = [{ itemId: flour, countedQty: 8 }];
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, sheet, null));

    // A double-click on "Complete": same sheet, nothing changed.
    const again = withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, sheet, null));
    await expect(again).rejects.toMatchObject({ code: "stock_count_input", reason: "not_open" });
    await expect(again).rejects.toSatisfy((e: StockCountInputError) =>
      e.messageFor("en") === "This count has already been completed");
    const cleared = withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: null }]));
    await expect(cleared).rejects.toMatchObject({ reason: "not_open" });

    expect(await onHand(tenantId, flour, kitchen)).toBe(8); // adjusted once, not twice
    expect((await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === flour))
      .toMatchObject({ countedQty: 8, varianceQty: -2 });
  });

  it("cannot see or save another tenant's count", async () => {
    const mine = await openKitchenCount();
    const theirs = await openKitchenCount();

    expect(await getCountSheet(mine.tenantId, theirs.countId)).toBeNull();
    await expect(withTenant(mine.tenantId, (tx) => saveCountEntries(tx, mine.tenantId, theirs.countId, [
      { itemId: mine.flour, countedQty: 1 },
    ]))).rejects.toMatchObject({ reason: "not_found" });
  });

  it("shows a completed count as the record of what was counted, not today's stock", async () => {
    const { tenantId, kitchen, flour, eggs, countId } = await openKitchenCount();
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [{ itemId: flour, countedQty: 8 }], null));
    // Life goes on after the count: more stock arrives, and the item is later retired.
    await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 100, uom: "g" });
    await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 12, uom: "each" });
    await withTenant(tenantId, (tx) => tx.update(inventoryItems).set({ isActive: false }).where(eq(inventoryItems.id, flour)));

    expect((await getCountSheet(tenantId, countId))!.rows).toMatchObject([
      { itemId: flour, nameEn: "Flour", baseUom: "g", systemQty: 10, countedQty: 8, varianceQty: -2 },
    ]);
  });

  it("lists counts newest first with where they were taken and how much they found", async () => {
    const { tenantId, branchId, flour, eggs, countId: first } = await openKitchenCount();
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, first, [
      { itemId: flour, countedQty: 8 }, { itemId: eggs, countedQty: 4 }, // eggs matched: counted, no variance
    ], null));
    const shelf = await seedLocation(tenantId, branchId, "retail");
    const second = await withTenant(tenantId, (tx) => openCount(tx, { tenantId, branchId, locationId: shelf }));

    expect(await listCountSummaries(tenantId)).toMatchObject([
      { id: second.id, status: "open", locationName: "Front Shelf", countedLines: 0, varianceLines: 0 },
      { id: first, status: "committed", locationName: "Kitchen", countedLines: 2, varianceLines: 1 },
    ]);
    expect(await listCountSummaries((await openKitchenCount()).tenantId)).toHaveLength(1); // other tenants' counts stay out
  });

  it("starting a count needs only the location, and resumes the one already open there", async () => {
    const { tenantId, branchId } = await seedInventoryTenant();
    const kitchen = await seedLocation(tenantId, branchId, "kitchen");
    const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });

    const started = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
    expect(started).toMatchObject({ branchId, locationId: kitchen, status: "open" });

    // Two open counts on one shelf would each post their own variance at completion.
    const again = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
    expect(again.id).toBe(started.id);

    // Once it is completed, the next start is a fresh count.
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, started.id, [{ itemId: flour, countedQty: 1 }], null));
    const next = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
    expect(next.id).not.toBe(started.id);
  });

  it("will not start a count on a location that is not this tenant's", async () => {
    const mine = await seedInventoryTenant();
    const theirs = await seedInventoryTenant();
    const theirKitchen = await seedLocation(theirs.tenantId, theirs.branchId, "kitchen");

    await expect(withTenant(mine.tenantId, (tx) => startCount(tx, {
      tenantId: mine.tenantId, locationId: theirKitchen, startedByUserId: null,
    }))).rejects.toMatchObject({ code: "stock_count_input", reason: "location_not_found" });
    expect(await listCountSummaries(theirs.tenantId)).toHaveLength(0);
  });

  it("audits each save that changes the sheet, so an edited or withdrawn figure leaves a trace", async () => {
    const { tenantId, flour, eggs, countId } = await openKitchenCount();
    const audit = { actorUserId: null, fingerprint: emptyFingerprint() };
    const saves = () => withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "inventory.count.saved")));

    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 8 }, { itemId: eggs, countedQty: 4 },
    ], audit));
    // Same sheet again: nothing changed, so nothing to record.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 8 }, { itemId: eggs, countedQty: 4 },
    ], audit));
    expect(await saves()).toMatchObject([{ entityType: "stock_count", entityId: countId, metadata: { recorded: 2, cleared: 0 } }]);

    // The flour shortage is withdrawn before completion — the trail has to show that.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: null }, { itemId: eggs, countedQty: 4 },
    ], audit));
    const events = await saves();
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.metadata)).toContainEqual(expect.objectContaining({ recorded: 0, cleared: 1 }));
  });

  it("refuses a sheet naming an item this tenant does not have", async () => {
    const mine = await openKitchenCount();
    const theirs = await openKitchenCount();

    // The line's foreign key alone would accept it, leaving a count that can never be completed.
    await expect(withTenant(mine.tenantId, (tx) => saveCountEntries(tx, mine.tenantId, mine.countId, [
      { itemId: theirs.flour, countedQty: 3 },
    ]))).rejects.toMatchObject({ code: "stock_count_input", reason: "unknown_item" });
    expect((await getCountSheet(mine.tenantId, mine.countId))!.rows.every((r) => r.countedQty === null)).toBe(true);
  });
});
