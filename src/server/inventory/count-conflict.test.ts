import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { getCountSheet } from "./read";
import { saveCountEntries, recountCountLines, startCount } from "./service";
import { StockCountConflictError } from "./errors";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";

/** A kitchen with flour and eggs, a count started on it, and the sheet as two people loaded it. */
async function twoPeopleOnOneSheet() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  const eggs = await seedItem(tenantId, { nameEn: "Eggs", baseUom: "each" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  await stockLot(tenantId, { itemId: eggs, locationId: kitchen, baseQty: 4, uom: "each" });
  const count = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
  const loaded = (await getCountSheet(tenantId, count.id))!.rows;
  const versionOf = (itemId: string) => loaded.find((r) => r.itemId === itemId)!.version;
  return { tenantId, flour, eggs, countId: count.id, versionOf };
}

const rowOf = async (tenantId: string, countId: string, itemId: string) =>
  (await getCountSheet(tenantId, countId))!.rows.find((r) => r.itemId === itemId)!;

describe("stock count sheet shared by two people", () => {
  it("refuses a save typed against a line a colleague has since saved, and hands back their figure", async () => {
    const { tenantId, flour, eggs, countId, versionOf } = await twoPeopleOnOneSheet();
    // Both loaded the sheet with the eggs uncounted. Huda counts them: 3.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: eggs, countedQty: 3, expectedVersion: versionOf(eggs) },
    ]));

    // Omar's page still shows the eggs blank. He counts the flour and, on his stale page, "clears" the eggs.
    const stale = withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 8, expectedVersion: versionOf(flour) },
      { itemId: eggs, countedQty: null, expectedVersion: versionOf(eggs) },
    ]));

    await expect(stale).rejects.toBeInstanceOf(StockCountConflictError);
    await expect(stale).rejects.toMatchObject({
      code: "stock_count_conflict",
      lines: [{ itemId: eggs, nameEn: "Eggs", systemQty: 4, countedQty: 3, version: 2 }],
    });
    await expect(stale).rejects.toSatisfy((e: StockCountConflictError) =>
      e.messageFor("en") === "Someone else changed Eggs while you were counting. Nothing was saved; their figures are now shown. Check them, then save again.");

    // Huda's eggs survive, and none of Omar's save landed — not even the flour.
    expect(await rowOf(tenantId, countId, eggs)).toMatchObject({ countedQty: 3, version: 2 });
    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ countedQty: null, version: 1 });
  });

  it("saves a changed line without touching the lines that were not sent", async () => {
    const { tenantId, flour, eggs, countId, versionOf } = await twoPeopleOnOneSheet();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: eggs, countedQty: 3, expectedVersion: versionOf(eggs) },
    ]));

    // Omar sends only what he changed: the flour. His blank eggs field says nothing.
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: flour, countedQty: 8, expectedVersion: versionOf(flour) },
    ]));

    expect(await rowOf(tenantId, countId, flour)).toMatchObject({ countedQty: 8, version: 2 });
    expect(await rowOf(tenantId, countId, eggs)).toMatchObject({ countedQty: 3, version: 2 });
  });

  it("refuses to recount a line from a stale page", async () => {
    const { tenantId, eggs, countId, versionOf } = await twoPeopleOnOneSheet();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: eggs, countedQty: 3 }]));

    await expect(withTenant(tenantId, (tx) => recountCountLines(tx, tenantId, countId, [
      { itemId: eggs, expectedVersion: versionOf(eggs) },
    ]))).rejects.toMatchObject({ code: "stock_count_conflict" });
    expect(await rowOf(tenantId, countId, eggs)).toMatchObject({ countedQty: 3 });
  });

  it("a save that changes nothing leaves the line's version alone", async () => {
    const { tenantId, eggs, countId } = await twoPeopleOnOneSheet();
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: eggs, countedQty: 3 }]));

    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: eggs, countedQty: 3, expectedVersion: 2 }]));

    expect(await rowOf(tenantId, countId, eggs)).toMatchObject({ countedQty: 3, version: 2 });
  });
});
