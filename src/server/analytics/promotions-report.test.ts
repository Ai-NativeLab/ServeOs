import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setVatEnabled } from "@/server/tenancy/settings";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, cancelOrderByToken } from "@/server/ordering/service";
import { createPromotion } from "@/server/promotions/service";
import { getPromotionUsage, getDiscountsGiven } from "./service";

describe("getPromotionUsage (#225)", () => {
  it("sums uses and money per promotion, excludes cancelled orders, and stays out of Discounts given", async () => {
    const [t] = await db.insert(tenants).values({ slug: "promo-report", name: "T", country: "EG" }).returning();
    await seedDefaultPlans();
    await startTrial(t.id, "pro");
    await setVatEnabled(t.id, false);
    const branch = await createBranch(t.id, { name: "Main" });
    await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
    const cat = await createCategory(t.id, { nameEn: "C", nameAr: "ج" });
    const p = await createProduct(t.id, { nameEn: "P", nameAr: "ب", basePrice: "100", categoryId: cat.id });
    await updateProduct(t.id, p.id, { isPublished: true });
    await createPromotion(t.id, { nameEn: "Ten", code: "TENOFF", type: "fixed", value: "10" }, { fingerprint: emptyFingerprint() });
    const order = (phone: string) => placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "C", customerPhone: phone, couponCode: "TENOFF",
      lines: [{ productId: p.id, quantity: 1, selectedOptionIds: [] }],
    });
    await order("01011111111");
    await order("01022222222");
    const cancelled = await order("01033333333");
    await cancelOrderByToken(t.id, cancelled.statusToken);

    const usage = await getPromotionUsage(t.id, 30);
    expect(usage.byPromotion).toHaveLength(1);
    expect(usage.byPromotion[0]).toMatchObject({ code: "TENOFF", uses: 2, lineDiscount: 20, deliveryDiscount: 0, overLimit: 0 });
    expect(usage.total).toBe(20);
    expect((await getDiscountsGiven(t.id, 30)).total).toBe(0);
  });
});
