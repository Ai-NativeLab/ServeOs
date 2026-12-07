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
import { products } from "@/server/catalog/schema";
import { lowStockBadges, recentOrderNotices } from "./urgency";
import { getConversionSettings, updateConversionSettings } from "./settings";
import { emptyFingerprint } from "@/server/audit/fingerprint";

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
    const counts = (threshold: number | null) => lowStockBadges(t.id, { threshold, showCount: true });
    expect(await counts(null)).toEqual({});
    expect(await counts(5)).toEqual({ [tea.id]: 3 });
    await updateProduct(t.id, tea.id, { stockQuantity: 0 });
    expect(await counts(5)).toEqual({}); // sold out is not "only 0 left"
    await updateProduct(t.id, cake.id, { trackStock: false });
    expect(await counts(50)).toEqual({});
  });

  it("sends only that a product is low — no count — unless the store shows counts", async () => {
    const { t, tea, cake } = await setup("urg-stock-state");
    await updateProduct(t.id, tea.id, { trackStock: true, stockQuantity: 3 });
    await updateProduct(t.id, cake.id, { trackStock: true, stockQuantity: 40 });
    const hidden = await lowStockBadges(t.id, { threshold: 5, showCount: false });
    expect(hidden).toEqual({ [tea.id]: null });
    expect(Object.values(hidden).every((v) => v === null)).toBe(true);
    // Counts shown: still only for products at or below the threshold.
    expect(await lowStockBadges(t.id, { threshold: 5, showCount: true })).toEqual({ [tea.id]: 3 });
  });

  it("the show-counts switch is off by default and saved as a setting", async () => {
    const { t } = await setup("urg-stock-setting");
    expect((await getConversionSettings(t.id)).urgency.lowStockShowCount).toBe(false);
    const saved = await updateConversionSettings(t.id, { urgency: { lowStockThreshold: 5, lowStockShowCount: true } }, { fingerprint: emptyFingerprint() });
    expect(saved.urgency.lowStockShowCount).toBe(true);
  });
});

describe("recently ordered", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** One completed order of `productId`, delivered to `areaId` or picked up. */
  async function completedOrder(s: Setup, productId: string, areaId: string | null, who = "Mona Hassan", phone = "01012345678") {
    const placed = await placeOrder(s.t.id, {
      branchId: s.branch.id, customerName: who, customerPhone: phone,
      ...(areaId ? { fulfillmentType: "delivery" as const, areaId, addressText: "Flat 4, 9 Road 233" } : { fulfillmentType: "pickup" as const }),
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await withTenant(s.t.id, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, placed.orderId)));
    return placed;
  }

  it("comes from completed orders in the window: product and area only, never a name or a phone", async () => {
    const s = await setup("urg-recent");
    for (let i = 0; i < 3; i++) await completedOrder(s, s.tea.id, s.area.id);
    await completedOrder(s, s.cake.id, null, "Omar", "01198765432");
    await completedOrder(s, s.cake.id, null, "Omar", "01198765432");
    await placeOrder(s.t.id, { // pending: never shown
      branchId: s.branch.id, fulfillmentType: "pickup", customerName: "Pending", customerPhone: "01011111111",
      lines: [{ productId: s.cake.id, quantity: 1, selectedOptionIds: [] }],
    });
    const notices = await recentOrderNotices(s.t.id, 48);
    expect(notices).toHaveLength(5);
    expect(notices.map((n) => [n.productNameEn, n.areaNameEn, n.areaNameAr]).sort()).toEqual([
      ["Cake", null, null], ["Cake", null, null], ["Tea", "Maadi", "المعادي"], ["Tea", "Maadi", "المعادي"], ["Tea", "Maadi", "المعادي"],
    ]);
    // The payload carries nothing that could identify or reach a customer.
    const payload = JSON.stringify(notices);
    for (const secret of ["Mona", "Hassan", "Omar", "0101", "0119", "Flat", "Road 233"]) expect(payload).not.toContain(secret);
    expect(Object.keys(notices[0]).sort()).toEqual(["areaNameAr", "areaNameEn", "hoursAgo", "productNameAr", "productNameEn"]);
    // Outside the window: nothing.
    expect(await recentOrderNotices(s.t.id, 1, new Date(Date.now() + 5 * 3_600_000))).toEqual([]);
  });

  it("shows nothing until the store had five qualifying orders in the window", async () => {
    const s = await setup("urg-five");
    for (let i = 0; i < 4; i++) await completedOrder(s, s.tea.id, null);
    expect(await recentOrderNotices(s.t.id, 48)).toEqual([]);
    await completedOrder(s, s.cake.id, null);
    expect(await recentOrderNotices(s.t.id, 48)).toHaveLength(5);
  });

  it("never names an area that had fewer than three orders in the window", async () => {
    const s = await setup("urg-area");
    const quiet = await createDeliveryArea(s.t.id, s.branch.id, { nameEn: "Quiet Lane", nameAr: "حارة", deliveryFee: "10", minOrderAmount: "0" });
    for (let i = 0; i < 3; i++) await completedOrder(s, s.tea.id, s.area.id);
    await completedOrder(s, s.cake.id, quiet.id);
    await completedOrder(s, s.cake.id, quiet.id);
    const notices = await recentOrderNotices(s.t.id, 48);
    expect(notices).toHaveLength(5);
    expect(JSON.stringify(notices)).not.toContain("Quiet Lane");
    expect(JSON.stringify(notices)).not.toContain("حارة");
    expect(notices.filter((n) => n.areaNameEn === "Maadi")).toHaveLength(3);
    expect(notices.filter((n) => n.productNameEn === "Cake").every((n) => n.areaNameEn === null && n.areaNameAr === null)).toBe(true);
  });

  it("never shows a prescription-only product, and those orders do not count toward the five", async () => {
    const s = await setup("urg-rx");
    const pill = await createProduct(s.t.id, { nameEn: "Pill", nameAr: "حبوب", basePrice: "50", categoryId: s.tea.categoryId });
    await updateProduct(s.t.id, pill.id, { isPublished: true });
    await withTenant(s.t.id, (tx) => tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, pill.id)));
    for (let i = 0; i < 4; i++) await completedOrder(s, s.tea.id, null);
    await completedOrder(s, pill.id, null);
    expect(await recentOrderNotices(s.t.id, 48)).toEqual([]);
    await completedOrder(s, s.cake.id, null);
    const notices = await recentOrderNotices(s.t.id, 48);
    expect(notices).toHaveLength(5);
    expect(JSON.stringify(notices)).not.toContain("Pill");
  });

  it("rounds the time to the hour", async () => {
    const s = await setup("urg-hour");
    for (let i = 0; i < 5; i++) await completedOrder(s, s.tea.id, null);
    const latest = Math.max(...(await withTenant(s.t.id, (tx) => tx.select().from(orders))).map((o) => o.placedAt.getTime()));
    const placedAt = new Date(latest);
    const at = (ms: number) => new Date(placedAt.getTime() + ms);
    expect((await recentOrderNotices(s.t.id, 48, at(7 * 60_000)))[0].hoursAgo).toBe(1);
    expect((await recentOrderNotices(s.t.id, 48, at(155 * 60_000)))[0].hoursAgo).toBe(3);
  });
});
