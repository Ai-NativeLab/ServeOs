import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getCountSheet } from "./read";
import {
  addCountLines, addNewItemsToCount, adjustStock, completeCount, onHand, recountCountLines,
  saveCountEntries, startCount,
} from "./service";
import { stockLedger } from "./schema";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";
import { getCountVariance } from "@/server/analytics/service";

/** A kitchen holding 10 g of flour and 4 eggs, with a count just started on it. */
async function startedKitchenCount() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  const eggs = await seedItem(tenantId, { nameEn: "Eggs", baseUom: "each" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 4, uom: "each" });
  const count = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
  return { tenantId, branchId, kitchen, flour, eggs, countId: count.id };
}

/** Stock leaving (negative) or arriving (positive) outside the count: a sale, a delivery. */
const move = (tenantId: string, itemId: string, locationId: string, baseQty: number) =>
  withTenant(tenantId, (tx) => adjustStock(tx, { tenantId, itemId, locationId, baseQty, uom: "g", note: "moved during the count" }));

const rowOf = async (tenantId: string, countId: string, itemId: string) =>
  (await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === itemId);

const postedFor = async (tenantId: string, countId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(stockLedger)
    .where(and(eq(stockLedger.refType, "stock_count"), eq(stockLedger.refId, countId)))))
    .map((r) => [r.itemId, Number(r.qty)]);

describe("stock count snapshot", () => {
  it("snapshots every item's system quantity when the count starts, and keeps showing that figure after stock moves", async () => {
    const { tenantId, kitchen, flour, eggs, countId } = await startedKitchenCount();

    await move(tenantId, flour, kitchen, +5); // a delivery lands mid-count

    const sheet = (await getCountSheet(tenantId, countId))!;
    expect(sheet.rows).toMatchObject([
      { itemId: eggs, systemQty: 4, countedQty: null, movementQty: 0, needsReview: false },
      // Still the 10 the count started against, with the delivery shown beside it.
      { itemId: flour, systemQty: 10, countedQty: null, movementQty: 5, needsReview: false },
    ]);
    expect(sheet.rows.every((r) => r.snapshotAt instanceof Date && r.version === 1)).toBe(true);
  });

  it("snapshots an item created after the count started at the moment it is added to the count", async () => {
    const { tenantId, kitchen, countId } = await startedKitchenCount();
    const sugar = await seedItem(tenantId, { nameEn: "Sugar", baseUom: "g" });
    await stockLot(tenantId, { itemId: sugar, locationId: kitchen, baseQty: 5, uom: "g" });

    // Not on the sheet until it is added: the sheet shows stored snapshots only.
    const before = (await getCountSheet(tenantId, countId))!;
    expect(before.rows.map((r) => r.nameEn)).toEqual(["Eggs", "Flour"]);
    expect(before.totals.newItems).toBe(1);

    expect(await withTenant(tenantId, (tx) => addNewItemsToCount(tx, tenantId, countId))).toBe(1);
    await move(tenantId, sugar, kitchen, +2);

    expect(await rowOf(tenantId, countId, sugar)).toMatchObject({ systemQty: 5, countedQty: null, movementQty: 2 });
    expect((await getCountSheet(tenantId, countId))!.totals.newItems).toBe(0);
  });

  it("no movement: completing posts counted minus the snapshot, and the record shows nothing moved", async () => {
    const { tenantId, kitchen, flour, countId } = await startedKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 8 }]));
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ systemQty: 10, varianceQty: -2, movementQty: 0, needsReview: false });

    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null));

    expect(await postedFor(tenantId, countId)).toEqual([[flour, -2]]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(8);
    // The closed count is the record of what was counted: the uncounted eggs are not on it.
    expect((await getCountSheet(tenantId, countId))!.rows).toMatchObject([
      { itemId: flour, systemQty: 10, countedQty: 8, varianceQty: -2, movementQty: 0, needsReview: false },
    ]);
  });

  it("movement between start and save: the line is flagged, and the count cannot be completed until it is dealt with", async () => {
    const { tenantId, kitchen, flour, countId } = await startedKitchenCount();
    await move(tenantId, flour, kitchen, -3); // three sold after the count started
    // The counter finds 7 on the shelf. Against the snapshot of 10 that reads as 3 missing.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 7 }]));

    expect(await rowOf(tenantId, countId, flour)).toMatchObject({
      systemQty: 10, countedQty: 7, varianceQty: -3, movementQty: -3, needsReview: true,
    });
    const complete = withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null));
    await expect(complete).rejects.toMatchObject({
      code: "stock_count_movement",
      lines: [{ itemId: flour, nameEn: "Flour", systemQty: 10, countedQty: 7, movementQty: -3 }],
    });

    // Nothing was posted: posting −3 on top of a ledger already at 7 would leave 4 against a shelf of 7.
    expect(await postedFor(tenantId, countId)).toEqual([]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(7);
    expect((await getCountSheet(tenantId, countId))!.count.status).toBe("open");
  });

  it("movement after save and before completion: acknowledged, the variance shown is the variance posted", async () => {
    const { tenantId, kitchen, flour, countId } = await startedKitchenCount();
    // System 10, counted 10: the sheet shows a variance of 0.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 10 }]));
    await move(tenantId, flour, kitchen, -3); // three sold after the shelf was counted

    await expect(withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null)))
      .rejects.toMatchObject({ code: "stock_count_movement" });

    // The counter confirms the three left after they counted.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 10, acknowledgeMovementQty: -3 },
    ]));
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({
      varianceQty: 0, movementQty: -3, acknowledgedMovementQty: -3, needsReview: false,
    });
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null));

    // Variance 0 was shown, so nothing is posted, and the ledger stays at the shelf's 7.
    expect(await postedFor(tenantId, countId)).toEqual([]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(7);
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ countedQty: 10, varianceQty: 0, movementQty: -3 });
  });

  it("an acknowledgement covers the movement it named: stock that moves again is flagged again", async () => {
    const { tenantId, kitchen, flour, countId } = await startedKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 10 }]));
    await move(tenantId, flour, kitchen, -3);
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 10, acknowledgeMovementQty: -3 },
    ]));

    await move(tenantId, flour, kitchen, -1);

    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ movementQty: -4, acknowledgedMovementQty: -3, needsReview: true });
    await expect(withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null)))
      .rejects.toMatchObject({ code: "stock_count_movement", lines: [{ itemId: flour, movementQty: -4 }] });
    // Acknowledging a figure the ledger no longer shows is refused, with the current one.
    await expect(withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 10, acknowledgeMovementQty: -3 },
    ]))).rejects.toMatchObject({ code: "stock_count_movement", lines: [{ itemId: flour, movementQty: -4 }] });
  });

  it("recount: re-snapshots that one line at the moment of the recount, and the new count is measured against it", async () => {
    const { tenantId, kitchen, flour, eggs, countId } = await startedKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 10 }, { itemId: eggs, countedQty: 3 },
    ]));
    await move(tenantId, flour, kitchen, -3);
    const stale = (await rowOf(tenantId, countId, flour))!;
    expect(stale).toMatchObject({ needsReview: true, version: 2 });

    await withTenant(tenantId, (tx) => recountCountLines(tx, tenantId, countId, [{ itemId: flour, expectedVersion: stale.version }]));

    const fresh = (await rowOf(tenantId, countId, flour))!;
    expect(fresh).toMatchObject({ systemQty: 7, countedQty: null, varianceQty: null, movementQty: 0, needsReview: false, version: 3 });
    expect(fresh.snapshotAt.getTime()).toBeGreaterThan(stale.snapshotAt.getTime());
    // Only the recounted line moved; the eggs keep their figure from the start.
    expect(await rowOf(tenantId, countId, eggs)).toMatchObject({ systemQty: 4, countedQty: 3, version: 2 });

    // Counted again: 6 on the shelf against the fresh 7.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 6 }]));
    await withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null));

    expect((await postedFor(tenantId, countId)).sort()).toEqual([[eggs, -1], [flour, -1]].sort());
    expect(await onHand(tenantId, flour, kitchen)).toBe(6);
  });

  it("the API path measures a counted line against the count's stored snapshot, and can recount in one call", async () => {
    const { tenantId, kitchen, flour, countId } = await startedKitchenCount();
    await move(tenantId, flour, kitchen, -3);

    await withTenant(tenantId, (tx) => addCountLines(tx, tenantId, countId, [{ itemId: flour, countedQty: 7 }]));
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ systemQty: 10, varianceQty: -3, needsReview: true });

    // "I am counting it now": the snapshot is retaken as the figure is recorded.
    await withTenant(tenantId, (tx) => addCountLines(tx, tenantId, countId, [{ itemId: flour, countedQty: 7, recount: true }]));
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ systemQty: 7, countedQty: 7, varianceQty: 0, needsReview: false });
  });

  it("the count variance report lists what was counted, not the snapshot lines nobody has counted", async () => {
    const { tenantId, flour, countId } = await startedKitchenCount();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: flour, countedQty: 8 }]));

    // The uncounted eggs must not read as "counted 0, 4 missing".
    expect(await getCountVariance(tenantId, 30)).toEqual([
      { countId, itemId: flour, name: "Flour", counted: 8, expected: 10, variance: -2 },
    ]);
  });
});
