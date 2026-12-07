import { describe, it, expect, vi } from "vitest";
import pg from "pg";
import { withTenant } from "@/db/with-tenant";
import { getCountSheet } from "./read";
import { addNewItemsToCount, adjustStock, completeCount, onHand, saveCountEntries, startCount } from "./service";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";

/** A kitchen with `n` items (Item 01 … Item n), 10 of each on the shelf, and a count started. */
async function kitchenWith(n: number) {
  const { tenantId, branchId } = await seedInventoryTenant();
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const items: string[] = [];
  for (let i = 1; i <= n; i++) {
    const id = await seedItem(tenantId, { nameEn: `Item ${String(i).padStart(2, "0")}`, baseUom: "g" });
    await stockLot(tenantId, { itemId: id, locationId: kitchen, baseQty: 10, uom: "g" });
    items.push(id);
  }
  const count = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId: kitchen, startedByUserId: null }));
  return { tenantId, kitchen, items, countId: count.id };
}

/** How many statements one operation sends, transaction bookkeeping included. */
async function statementsDuring(run: () => Promise<unknown>): Promise<number> {
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    await run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

describe("stock count at scale", () => {
  it("pages the sheet, with totals for the whole count whichever page is open", async () => {
    const { tenantId, kitchen, items, countId } = await kitchenWith(7);
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [
      { itemId: items[0], countedQty: 10 }, { itemId: items[4], countedQty: 12 }, { itemId: items[6], countedQty: 7 },
    ]));
    await withTenant(tenantId, (tx) => adjustStock(tx, { tenantId, itemId: items[6], locationId: kitchen, baseQty: -1, uom: "g" }));

    const first = (await getCountSheet(tenantId, countId, { pageSize: 3 }))!;
    expect(first.rows.map((r) => r.nameEn)).toEqual(["Item 01", "Item 02", "Item 03"]);
    expect(first).toMatchObject({ page: 1, pageSize: 3, totalRows: 7 });
    expect(first.totals).toMatchObject({ lines: 7, counted: 3, over: 1, under: 1, needsReview: 1 });

    const last = (await getCountSheet(tenantId, countId, { pageSize: 3, page: 3 }))!;
    expect(last.rows.map((r) => r.nameEn)).toEqual(["Item 07"]);
    expect(last.totals).toEqual(first.totals);
    // A page past the end, or a junk page number, lands on a real page rather than an empty one.
    expect((await getCountSheet(tenantId, countId, { pageSize: 3, page: 99 }))!.page).toBe(3);
    expect((await getCountSheet(tenantId, countId, { pageSize: 3, page: Number.NaN }))!.page).toBe(1);

    const review = (await getCountSheet(tenantId, countId, { filter: "review" }))!;
    expect(review.rows.map((r) => r.nameEn)).toEqual(["Item 07"]);
    expect(review.totalRows).toBe(1);
    expect((await getCountSheet(tenantId, countId, { filter: "uncounted", pageSize: 3 }))!)
      .toMatchObject({ totalRows: 4, rows: [{ nameEn: "Item 02" }, { nameEn: "Item 03" }, { nameEn: "Item 04" }] });
    expect((await getCountSheet(tenantId, countId, { filter: "counted" }))!.totalRows).toBe(3);
  });

  it("finds items by name across the whole sheet, since a paged sheet cannot be searched in the browser", async () => {
    const { tenantId, items, countId } = await kitchenWith(7);
    const sugar = await seedItem(tenantId, { nameEn: "Brown Sugar 100%", baseUom: "g" });
    await withTenant(tenantId, (tx) => addNewItemsToCount(tx, tenantId, countId));
    await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, [{ itemId: items[6], countedQty: 9 }]));

    // "item 0" is on every page of a 3-per-page sheet; the search spans them all.
    const found = (await getCountSheet(tenantId, countId, { q: "item 0", pageSize: 3, page: 3 }))!;
    expect(found).toMatchObject({ totalRows: 7, page: 3, rows: [{ nameEn: "Item 07" }] });
    expect(found.totals.lines).toBe(8); // totals stay those of the whole count

    expect((await getCountSheet(tenantId, countId, { q: "  SUGAR " }))!.rows.map((r) => r.itemId)).toEqual([sugar]);
    // % and _ are text to find, not wildcards.
    expect((await getCountSheet(tenantId, countId, { q: "100%" }))!.rows.map((r) => r.itemId)).toEqual([sugar]);
    expect((await getCountSheet(tenantId, countId, { q: "%" }))!.totalRows).toBe(1);
    expect((await getCountSheet(tenantId, countId, { q: "_" }))!.totalRows).toBe(0);
    // A search narrows within a filter.
    expect((await getCountSheet(tenantId, countId, { q: "item", filter: "counted" }))!.rows.map((r) => r.nameEn)).toEqual(["Item 07"]);
  });

  it("saves and completes a count in the same number of statements however many lines it has", async () => {
    // Half the lines short by 2 (drawn from lots), half over by 3 (a surplus lot each).
    const run = async (n: number) => {
      const { tenantId, kitchen, items, countId } = await kitchenWith(n);
      const entries = items.map((itemId, i) => ({ itemId, countedQty: i % 2 === 0 ? 8 : 13 }));
      const save = await statementsDuring(() => withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, countId, entries)));
      const complete = await statementsDuring(() => withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, [], null)));
      expect(await onHand(tenantId, items[0], kitchen)).toBe(8);
      expect(await onHand(tenantId, items[1], kitchen)).toBe(13);
      return { save, complete };
    };

    const small = await run(4);
    const large = await run(40);

    expect(large).toEqual(small);
  });
});
