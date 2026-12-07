import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setVatEnabled } from "@/server/tenancy/settings";
import { placeOrder } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { lowStockCounts, recentOrderNotices } from "./urgency";

// Conversion spec §0, §6: urgency from real records only.

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "طعام" });
  const make = async (nameEn: string, nameAr: string) => {
    const p = await createProduct(t.id, { nameEn, nameAr, basePrice: "50", categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    return p;
  };
  const tea = await make("Tea", "شاي");
  const cake = await make("Cake", "كيك");
  const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "10", minOrderAmount: "0" });
  await setVatEnabled(t.id, false);
  return { t, branch, tea, cake, area };
}

describe("low stock", () => {
  it("is the real stock of tracked products at or below the threshold — off when no threshold", async () => {
    const { t, tea, cake } = await setup("urg-stock");
    await updateProduct(t.id, tea.id, { trackStock: true, stockQuantity: 3 });
    await updateProduct(t.id, cake.id, { trackStock: true, stockQuantity: 9 });
    expect(await lowStockCounts(t.id, null)).toEqual({});
    expect(await lowStockCounts(t.id, 5)).toEqual({ [tea.id]: 3 });
    await updateProduct(t.id, tea.id, { stockQuantity: 0 });
    expect(await lowStockCounts(t.id, 5)).toEqual({}); // sold out is not "only 0 left"
    await updateProduct(t.id, cake.id, { trackStock: false });
    expect(await lowStockCounts(t.id, 50)).toEqual({});
  });
});

describe("recently ordered", () => {
  it("comes from completed orders in the window: product and area only, never a name or a phone", async () => {
    const { t, branch, tea, cake, area } = await setup("urg-recent");
    const delivered = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "delivery", areaId: area.id, addressText: "Flat 4, 9 Road 233",
      customerName: "Mona Hassan", customerPhone: "01012345678",
      lines: [{ productId: tea.id, quantity: 1, selectedOptionIds: [] }],
    });
    const pickedUp = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Omar", customerPhone: "01198765432",
      lines: [{ productId: cake.id, quantity: 1, selectedOptionIds: [] }],
    });
    await placeOrder(t.id, { // pending: never shown
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Pending", customerPhone: "01011111111",
      lines: [{ productId: cake.id, quantity: 1, selectedOptionIds: [] }],
    });
    for (const id of [delivered.orderId, pickedUp.orderId]) {
      await withTenant(t.id, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, id)));
    }
    const notices = await recentOrderNotices(t.id, 48);
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => [n.productNameEn, n.areaNameEn, n.areaNameAr]).sort()).toEqual([
      ["Cake", null, null], ["Tea", "Maadi", "المعادي"],
    ]);
    // The payload carries nothing that could identify or reach a customer.
    const payload = JSON.stringify(notices);
    for (const secret of ["Mona", "Hassan", "Omar", "0101", "0119", "Flat", "Road 233"]) expect(payload).not.toContain(secret);
    expect(Object.keys(notices[0]).sort()).toEqual(["areaNameAr", "areaNameEn", "minutesAgo", "productNameAr", "productNameEn"]);
    // Outside the window: nothing.
    expect(await recentOrderNotices(t.id, 1, new Date(Date.now() + 5 * 3_600_000))).toEqual([]);
  });
});
