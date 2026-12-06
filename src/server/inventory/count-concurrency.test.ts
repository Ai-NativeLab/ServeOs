import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { commitCount, completeCount, onHand, openCount, saveCountEntries } from "./service";
import { stockCounts, stockLedger } from "./schema";
import { seedInventoryTenant, seedItem, seedLocation, stockLot } from "./test-helpers";

/** A kitchen holding 10 g of flour with a count open on it and flour counted at 8. */
async function countedKitchen() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const kitchen = await seedLocation(tenantId, branchId, "kitchen");
  const flour = await seedItem(tenantId, { nameEn: "Flour", baseUom: "g" });
  await stockLot(tenantId, { itemId: flour, locationId: kitchen, baseQty: 10, uom: "g" });
  const count = await withTenant(tenantId, (tx) => openCount(tx, { tenantId, branchId, locationId: kitchen }));
  await withTenant(tenantId, (tx) => saveCountEntries(tx, tenantId, count.id, [{ itemId: flour, countedQty: 8 }]));
  return { tenantId, branchId, kitchen, flour, countId: count.id };
}

const postedFor = (tenantId: string, countId: string) => withTenant(tenantId, (tx) =>
  tx.select().from(stockLedger).where(and(eq(stockLedger.refType, "stock_count"), eq(stockLedger.refId, countId))));

describe("stock count concurrency", () => {
  it("two staff completing the same count at once post its variances exactly once", async () => {
    const { tenantId, kitchen, flour, countId } = await countedKitchen();
    const sheet = [{ itemId: flour, countedQty: 8 }];

    const results = await Promise.allSettled([
      withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, sheet, null)),
      withTenant(tenantId, (tx) => completeCount(tx, tenantId, countId, sheet, null)),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "stock_count_input", reason: "not_open" });
    expect((await postedFor(tenantId, countId)).map((r) => Number(r.qty))).toEqual([-2]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(8);
  });

  it("two API commits of the same count at once post its variances exactly once", async () => {
    const { tenantId, kitchen, flour, countId } = await countedKitchen();

    const results = await Promise.allSettled([
      withTenant(tenantId, (tx) => commitCount(tx, tenantId, countId, null)),
      withTenant(tenantId, (tx) => commitCount(tx, tenantId, countId, null)),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await postedFor(tenantId, countId)).map((r) => Number(r.qty))).toEqual([-2]);
    expect(await onHand(tenantId, flour, kitchen)).toBe(8);
    const [count] = await withTenant(tenantId, (tx) => tx.select().from(stockCounts).where(eq(stockCounts.id, countId)));
    expect(count.status).toBe("committed");
  });
});
