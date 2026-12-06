import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { completeCount, onHand, sellableOnHand, startCount } from "./service";
import { inventoryItems, inventoryLots } from "./schema";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";

const DAY = 24 * 60 * 60 * 1000;
const daysFromNow = (n: number) => new Date(Date.now() + n * DAY);

async function lotsOf(tenantId: string, itemId: string) {
  const lots = await withTenant(tenantId, (tx) => tx.select().from(inventoryLots).where(eq(inventoryLots.itemId, itemId)));
  return new Map(lots.map((l) => [l.id, l]));
}

async function countTo(tenantId: string, locationId: string, itemId: string, countedQty: number) {
  const count = await withTenant(tenantId, (tx) => startCount(tx, { tenantId, locationId, startedByUserId: null }));
  await withTenant(tenantId, (tx) => completeCount(tx, tenantId, count.id, [{ itemId, countedQty }], null));
}

// What docs/flows/stock-counts.md and the sheet's help text say about lots.
describe("how a count variance reaches the lots", () => {
  it("a shortage on a perishable item is taken from the soonest-expiring lots first, expired ones included", async () => {
    const { tenantId, branchId } = await seedInventoryTenant();
    const shelf = await seedLocation(tenantId, branchId, "retail");
    const milk = await seedItem(tenantId, { nameEn: "Milk", baseUom: "each", isPerishable: true, kind: "finished_good" });
    const expired = await stockLot(tenantId, { itemId: milk, locationId: shelf, baseQty: 5, uom: "each", expiryAt: daysFromNow(-2), receivedAt: daysFromNow(-10) });
    const fresh = await stockLot(tenantId, { itemId: milk, locationId: shelf, baseQty: 5, uom: "each", expiryAt: daysFromNow(5), receivedAt: daysFromNow(-12) });

    await countTo(tenantId, shelf, milk, 3); // 10 on the books, 3 on the shelf

    const lots = await lotsOf(tenantId, milk);
    // All 5 expired go first, then 2 of the fresh — although the fresh lot was received earlier.
    expect(Number(lots.get(expired)!.qtyRemaining)).toBe(0);
    expect(Number(lots.get(fresh)!.qtyRemaining)).toBe(3);
    expect(await onHand(tenantId, milk, shelf)).toBe(3);
    expect(await withTenant(tenantId, (tx) => sellableOnHand(tx, milk, shelf))).toBe(3);
  });

  it("a shortage on a non-perishable item is taken from the oldest lots first", async () => {
    const { tenantId, branchId } = await seedInventoryTenant();
    const shelf = await seedLocation(tenantId, branchId, "retail");
    const nails = await seedItem(tenantId, { nameEn: "Nails", baseUom: "each" });
    const newer = await stockLot(tenantId, { itemId: nails, locationId: shelf, baseQty: 5, uom: "each", receivedAt: daysFromNow(-1) });
    const older = await stockLot(tenantId, { itemId: nails, locationId: shelf, baseQty: 5, uom: "each", receivedAt: daysFromNow(-30) });

    await countTo(tenantId, shelf, nails, 4);

    const lots = await lotsOf(tenantId, nails);
    expect(Number(lots.get(older)!.qtyRemaining)).toBe(0);
    expect(Number(lots.get(newer)!.qtyRemaining)).toBe(4);
  });

  it("a surplus becomes a COUNT-SURPLUS lot at the item's default cost, with no expiry date", async () => {
    const { tenantId, branchId } = await seedInventoryTenant();
    const shelf = await seedLocation(tenantId, branchId, "retail");
    const milk = await seedItem(tenantId, { nameEn: "Milk", baseUom: "each", isPerishable: true, kind: "finished_good" });
    await withTenant(tenantId, (tx) => tx.update(inventoryItems).set({ defaultUnitCost: "4.25" }).where(eq(inventoryItems.id, milk)));
    const dated = await stockLot(tenantId, { itemId: milk, locationId: shelf, baseQty: 5, uom: "each", expiryAt: daysFromNow(5) });

    await countTo(tenantId, shelf, milk, 8);

    const lots = await lotsOf(tenantId, milk);
    const surplus = [...lots.values()].find((l) => l.id !== dated)!;
    expect(surplus).toMatchObject({ lotCode: "COUNT-SURPLUS", expiryAt: null });
    expect(Number(surplus.qtyRemaining)).toBe(3);
    expect(Number(surplus.unitCost)).toBe(4.25);
    expect(Number(lots.get(dated)!.qtyRemaining)).toBe(5); // the dated lot is untouched
  });
});
