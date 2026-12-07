import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setBundleComponents } from "@/server/catalog/bundles";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { setVatEnabled } from "@/server/tenancy/settings";
import { placeOrder } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { createPromotion } from "@/server/promotions/service";
import { updateConversionSettings } from "./settings";
import { acceptPostPurchaseOffer } from "./post-purchase";
import { conversionUptake } from "./report";

// Conversion spec §7: uptake per tool, from the records each tool leaves.

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

describe("conversionUptake", () => {
  it("counts each tool's real uptake in the period, leaving cancelled orders out", async () => {
    const [t] = await db.insert(tenants).values({ slug: "uptake", name: "T", country: "EG" }).returning();
    await seedDefaultPlans();
    await startTrial(t.id, "pro");
    const branch = await createBranch(t.id, { name: "Main" });
    await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
    await setVatEnabled(t.id, false);
    const cat = await createCategory(t.id, { nameEn: "F", nameAr: "ف" });
    const make = async (nameEn: string, basePrice: string) => {
      const p = await createProduct(t.id, { nameEn, nameAr: nameEn, basePrice, categoryId: cat.id });
      await updateProduct(t.id, p.id, { isPublished: true });
      return p;
    };
    const [a, b, combo] = [await make("A", "100"), await make("B", "20"), await make("Combo", "100")];
    await setBundleComponents(t.id, combo.id, [{ productId: a.id, quantity: 1 }, { productId: b.id, quantity: 1 }], audit);
    await createPromotion(t.id, { nameEn: "Q", type: "quantity_tiers", productIds: [a.id], tiers: [{ minQuantity: 2, kind: "percent", value: "10" }] }, audit);
    await createPromotion(t.id, { nameEn: "Stay", code: "STAY10", type: "percentage", value: "10", channels: ["web"], perCustomerLimit: 1 }, audit);
    await updateConversionSettings(t.id, {
      exitOffer: { enabled: true, couponCode: "STAY10", messageEn: "Wait", messageAr: "انتظر" },
      postPurchase: { enabled: true, productId: b.id },
    }, audit);
    const base = { branchId: branch.id, fulfillmentType: "pickup" as const, customerName: "M", customerPhone: "01012345678" };
    const line = (productId: string, quantity = 1, origin?: "cross_sell") => ({ productId, quantity, selectedOptionIds: [], ...(origin ? { origin } : {}) });

    await placeOrder(t.id, { ...base, lines: [line(a.id, 2)] }); // quantity offer: 20 off
    const withBundle = await placeOrder(t.id, { ...base, lines: [line(combo.id, 2), line(b.id, 1, "cross_sell")], couponCode: "STAY10" });
    const first = await placeOrder(t.id, { ...base, lines: [line(b.id)] });
    await acceptPostPurchaseOffer(t.id, first.statusToken, { fingerprint: emptyFingerprint() });
    const cancelled = await placeOrder(t.id, { ...base, lines: [line(a.id, 3)] });
    await withTenant(t.id, (tx) => tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, cancelled.orderId)));

    const u = await conversionUptake(t.id, new Date(Date.now() - 3_600_000), new Date(Date.now() + 60_000));
    expect(u.quantityOffers).toEqual({ orders: 1, discount: "20.00" });
    expect(u.bundles).toEqual({ sold: 2, orders: 1, discount: "40.00" });
    expect(u.crossSell).toEqual({ adds: 1, orders: 1 });
    expect(u.postPurchase).toEqual({ orders: 1, revenue: "20.00" });
    // STAY10 on 200 (bundles) + 20 (cross-sold B) = 22 off.
    expect(u.exitOffer).toEqual({ code: "STAY10", orders: 1, discount: "22.00" });
    expect(withBundle.itemIdsByLine[0]).toHaveLength(2);

    const none = await conversionUptake(t.id, new Date(Date.now() - 7_200_000), new Date(Date.now() - 3_600_000));
    expect(none.bundles).toEqual({ sold: 0, orders: 0, discount: "0.00" });
  });
});
