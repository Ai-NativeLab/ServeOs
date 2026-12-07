import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering, createDeliveryArea } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { getCheckoutPricing, setServiceChargeRate, setVatEnabled, setVatRate } from "@/server/tenancy/settings";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { computeCheckoutTotals } from "@/lib/order-totals";
import { createPromotion, loadPromotionRules, setPromotionStatus } from "./service";
import { promotions, orderPromotions, orderItemPromotions } from "./schema";
import { CouponRejectedError, PromotionChangedError } from "./errors";

const audit = { fingerprint: emptyFingerprint(), actorUserId: null };

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const pizza = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pizza.id, { isPublished: true });
  const cola = await createProduct(t.id, { nameEn: "Cola", nameAr: "كولا", basePrice: "19.99", categoryId: cat.id });
  await updateProduct(t.id, cola.id, { isPublished: true });
  const area = await createDeliveryArea(t.id, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
  // EG defaults to 14% exclusive VAT; off here so totals read as plain sums.
  // The equality test turns VAT and a service charge on explicitly.
  await setVatEnabled(t.id, false);
  return { t, branch, pizza, cola, area };
}

const order = (branchId: string, lines: { productId: string; quantity: number }[], extra: Record<string, unknown> = {}) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Mona", customerPhone: "01012345678",
  lines: lines.map((l) => ({ ...l, selectedOptionIds: [] })), ...extra,
});

async function rowsFor(tenantId: string, orderId: string) {
  return withTenant(tenantId, async (tx) => ({
    promos: await tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, orderId)),
    lines: await tx.select().from(orderItemPromotions).where(eq(orderItemPromotions.orderId, orderId)),
  }));
}
async function usageOf(tenantId: string, id: string) {
  const [p] = await withTenant(tenantId, (tx) => tx.select().from(promotions).where(eq(promotions.id, id)));
  return p.usageCount;
}
async function orderCount(tenantId: string) {
  return (await withTenant(tenantId, (tx) => tx.select().from(orders))).length;
}

describe("placeOrder with promotions", () => {
  it("applies a coupon onto the lines, records it per order and per line, and counts the use", async () => {
    const { t, branch, pizza, cola } = await setup("pp-coupon");
    const p = await createPromotion(t.id, { nameEn: "Ten", code: "TENOFF", type: "percentage", value: "10" }, audit);
    const res = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }, { productId: cola.id, quantity: 3 }], { couponCode: "tenoff" }));
    const o = await getOrder(t.id, res.orderId);
    // 100 + 59.97 = 159.97 → 10% = 16.00 (15.997 rounds once), split 10.00 / 6.00.
    expect(o.items.map((i) => [i.discountAmount, i.lineTotal])).toEqual([["10.00", "90.00"], ["6.00", "53.97"]]);
    expect(o.subtotal).toBe("143.97");
    expect(o.discountAmount).toBe("0.00");
    const { promos, lines } = await rowsFor(t.id, res.orderId);
    expect(promos).toHaveLength(1);
    expect(promos[0]).toMatchObject({ promotionId: p.id, code: "TENOFF", lineDiscount: "16.00", deliveryDiscount: "0.00", customerPhone: "01012345678" });
    expect(lines.map((l) => l.amount).sort()).toEqual(["10.00", "6.00"]);
    expect(await usageOf(t.id, p.id)).toBe(1);
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.applied");
  });

  it("the browser's total equals the server's (VAT, service charge, offers and a coupon)", async () => {
    const { t, branch, pizza, cola } = await setup("pp-equal");
    await setVatEnabled(t.id, true);
    await setVatRate(t.id, 14);
    await setServiceChargeRate(t.id, 12);
    await createPromotion(t.id, { nameEn: "B2G1 cola", type: "buy_x_get_y", buyQuantity: 2, getQuantity: 1, productIds: [cola.id] }, audit);
    await createPromotion(t.id, { nameEn: "Happy", type: "percentage", value: "7.5" }, audit);
    await createPromotion(t.id, { nameEn: "Coupon", code: "FIVEOFF", type: "fixed", value: "5" }, audit);
    const lines = [{ productId: pizza.id, quantity: 2 }, { productId: cola.id, quantity: 4 }];
    const now = new Date();
    const rules = await loadPromotionRules(t.id, { channel: "web", branchId: branch.id, couponCode: "FIVEOFF" });
    const browser = computeCheckoutTotals({
      pricing: await getCheckoutPricing(t.id),
      lines: [{ productId: pizza.id, unitPrice: 100, quantity: 2 }, { productId: cola.id, unitPrice: 19.99, quantity: 4 }],
      rules, context: { now, timeZone: "Africa/Cairo", channel: "web", branchId: branch.id, deliveryFee: 0, couponCode: "FIVEOFF" },
    });
    const res = await placeOrder(t.id, order(branch.id, lines, { couponCode: "FIVEOFF", expectedPromotionDiscount: browser.promotions.discountTotal, now }));
    expect(res.total).toBe(browser.total);
    const o = await getOrder(t.id, res.orderId);
    expect(Number(o.vatAmount)).toBe(browser.vatAmount);
    expect(Number(o.serviceChargeAmount)).toBe(browser.serviceChargeAmount);
    // VAT is charged on the discounted base, service charge included.
    expect(browser.vatAmount).toBe(Math.round((browser.subtotal + browser.serviceChargeAmount) * 0.14 * 100) / 100);
    expect(browser.subtotal).toBeLessThan(browser.merchandiseSubtotal);
  });

  it("refuses a coupon with its reason and writes nothing", async () => {
    const { t, branch, pizza } = await setup("pp-refuse");
    await createPromotion(t.id, { nameEn: "Old", code: "OLDCODE", type: "fixed", value: "5", endsAt: new Date("2020-01-01T00:00:00Z") }, audit);
    await createPromotion(t.id, { nameEn: "Big", code: "BIGSPEND", type: "fixed", value: "5", minSubtotal: "500" }, audit);
    const err = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "oldcode" })).catch((e) => e);
    expect(err).toBeInstanceOf(CouponRejectedError);
    expect(err.code).toBe("coupon_expired");
    const min = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "bigspend" })).catch((e) => e);
    expect(min.code).toBe("coupon_minimum_not_met");
    expect(min.messageFor("en")).toContain("500.00");
    const unknown = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "nope" })).catch((e) => e);
    expect(unknown.code).toBe("coupon_invalid");
    expect(await orderCount(t.id)).toBe(0);
  });

  it("two shoppers racing for the last use: exactly one order gets it", async () => {
    const { t, branch, pizza } = await setup("pp-race");
    const p = await createPromotion(t.id, { nameEn: "Last", code: "LASTONE", type: "fixed", value: "10", usageLimit: 1 }, audit);
    const results = await Promise.allSettled([
      placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "LASTONE", customerPhone: "01011111111" })),
      placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "LASTONE", customerPhone: "01022222222" })),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(CouponRejectedError);
    expect(lost.reason.code).toBe("coupon_exhausted");
    expect(await usageOf(t.id, p.id)).toBe(1);
    expect(await orderCount(t.id)).toBe(1);
  });

  it("enforces the per-customer limit by phone", async () => {
    const { t, branch, pizza } = await setup("pp-percust");
    await createPromotion(t.id, { nameEn: "Once", code: "ONCEONLY", type: "fixed", value: "10", perCustomerLimit: 1 }, audit);
    await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "ONCEONLY" }));
    const again = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "ONCEONLY", customerPhone: "010 1234 5678" })).catch((e) => e);
    expect(again.code).toBe("coupon_exhausted");
    await expect(placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { couponCode: "ONCEONLY", customerPhone: "01099999999" }))).resolves.toBeTruthy();
  });

  it("counts one number as one customer however it is spelled (review #2)", async () => {
    const { t, branch, pizza } = await setup("pp-percust-spellings");
    await createPromotion(t.id, { nameEn: "Once", code: "ONCEPP", type: "fixed", value: "10", perCustomerLimit: 1 }, audit);
    const one = [{ productId: pizza.id, quantity: 1 }];
    await placeOrder(t.id, order(branch.id, one, { couponCode: "ONCEPP", customerPhone: "01012345678" }));
    for (const spelling of ["+201012345678", "00201012345678"]) {
      const again = await placeOrder(t.id, order(branch.id, one, { couponCode: "ONCEPP", customerPhone: spelling })).catch((e) => e);
      expect(again.code, spelling).toBe("coupon_exhausted");
    }
    expect(await orderCount(t.id)).toBe(1);
  });

  it("refuses when the discount the shopper saw is no longer the server's", async () => {
    const { t, branch, pizza } = await setup("pp-changed");
    const p = await createPromotion(t.id, { nameEn: "Happy", type: "percentage", value: "20" }, audit);
    await setPromotionStatus(t.id, p.id, "paused", audit);
    const err = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { expectedPromotionDiscount: 20 })).catch((e) => e);
    expect(err).toBeInstanceOf(PromotionChangedError);
    expect(err.code).toBe("promotion_changed");
    expect(await orderCount(t.id)).toBe(0);
  });

  it("refuses when the offers the storefront showed are not the ones that apply now, whatever the prices", async () => {
    const { t, branch, pizza } = await setup("pp-changed-ids");
    const p = await createPromotion(t.id, { nameEn: "Happy", type: "percentage", value: "20" }, audit);
    // Shown: no offers; now: one applies → refused, nothing written.
    const err = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { expectedPromotionIds: [] })).catch((e) => e);
    expect(err.code).toBe("promotion_changed");
    expect(await orderCount(t.id)).toBe(0);
    // Shown the same offer → placed, even though no amount was compared.
    await expect(placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { expectedPromotionIds: [p.id] }))).resolves.toBeTruthy();
  });

  it("free delivery waives the fee, stored as charged, with the waiver on the record", async () => {
    const { t, branch, pizza, area } = await setup("pp-freedel");
    await createPromotion(t.id, { nameEn: "Free delivery over 150", type: "free_delivery", minSubtotal: "150" }, audit);
    const res = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 2 }], {
      fulfillmentType: "delivery", areaId: area.id, addressText: "12 St", expectedPromotionDiscount: 25,
    }));
    const o = await getOrder(t.id, res.orderId);
    expect(o.deliveryFee).toBe("0.00");
    expect(o.total).toBe("200.00");
    const { promos } = await rowsFor(t.id, res.orderId);
    expect(promos[0]).toMatchObject({ type: "free_delivery", deliveryDiscount: "25.00", lineDiscount: "0.00" });
    // Below the threshold the fee is charged.
    const below = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }], { fulfillmentType: "delivery", areaId: area.id, addressText: "12 St" }));
    expect((await getOrder(t.id, below.orderId)).deliveryFee).toBe("25.00");
  });

  it("an automatic offer on another channel does not touch a web order", async () => {
    const { t, branch, pizza } = await setup("pp-channel");
    await createPromotion(t.id, { nameEn: "Till only", type: "percentage", value: "50", channels: ["pos"] }, audit);
    const res = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }]));
    expect(res.total).toBe(100);
  });
});

describe("placeOrder replay (offline till) with promotions", () => {
  it("accepts a sale whose coupon ran out meanwhile, counts it, and audits the overrun", async () => {
    const { t, branch, pizza } = await setup("pp-replay");
    const p = await createPromotion(t.id, { nameEn: "Last", code: "LASTONE", type: "fixed", value: "10", usageLimit: 1, channels: ["pos"] }, audit);
    await withTenant(t.id, (tx) => tx.update(promotions).set({ usageCount: 1 }).where(eq(promotions.id, p.id)));
    const res = await placeOrder(t.id, {
      ...order(branch.id, [{ productId: pizza.id, quantity: 1 }]),
      channel: "pos", customerName: "Walk-in", customerPhone: "000000000",
      replay: {
        occurredAt: new Date(), lineSnapshots: [{ productId: pizza.id, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        appliedPromotions: [{ promotionId: p.id, code: "LASTONE", nameEn: "Last", nameAr: "", type: "fixed", lineAmounts: [10], lineDiscount: 10, deliveryDiscount: 0 }],
      },
    });
    expect(res.total).toBe(90);
    expect(await usageOf(t.id, p.id)).toBe(2);
    const { promos } = await rowsFor(t.id, res.orderId);
    expect(promos[0]).toMatchObject({ overLimit: true, customerPhone: null });
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.limit_overrun");
  });

  // Changed by review #3: a claim for a promotion that does not exist used to
  // be recorded at the till's amount; it is now recorded at the server's
  // (nothing), and the till's claim survives only in the drift audit. A
  // promotion DELETED since the sale is covered in pos/promotions-replay.test.ts.
  it("records a claim for a promotion that does not exist at the server's amount (nothing), and flags the drift", async () => {
    const { t, branch, pizza } = await setup("pp-replay-drift");
    const res = await placeOrder(t.id, {
      ...order(branch.id, [{ productId: pizza.id, quantity: 1 }]),
      channel: "pos", customerName: "Walk-in", customerPhone: "000000000",
      replay: {
        occurredAt: new Date(), lineSnapshots: [{ productId: pizza.id, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        appliedPromotions: [{ promotionId: "00000000-0000-4000-8000-000000000000", code: "GONE", nameEn: "Gone", nameAr: "", type: "percentage", lineAmounts: [20], lineDiscount: 20, deliveryDiscount: 0 }],
      },
    });
    expect(res.total).toBe(100);
    const { promos } = await rowsFor(t.id, res.orderId);
    expect(promos).toHaveLength(0);
    const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.replay_drift");
  });
});

describe("getOrderPromotions (#225, item 10)", () => {
  it("returns which promotion and code applied, with the amount per line", async () => {
    const { getOrderPromotions } = await import("./service");
    const { t, branch, pizza, cola } = await setup("pp-view");
    await createPromotion(t.id, { nameEn: "Ten", code: "TENOFF", type: "percentage", value: "10" }, audit);
    const res = await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }, { productId: cola.id, quantity: 3 }], { couponCode: "TENOFF" }));
    const o = await getOrder(t.id, res.orderId);
    const [view] = await getOrderPromotions(t.id, res.orderId);
    expect(view).toMatchObject({ code: "TENOFF", nameEn: "Ten", lineDiscount: "16.00" });
    const byItem = Object.fromEntries(view.lines.map((l) => [o.items.find((i) => i.id === l.orderItemId)!.nameEn, l.amount]));
    expect(byItem).toEqual({ Margherita: "10.00", Cola: "6.00" });
    expect(await getOrderPromotions(t.id, (await placeOrder(t.id, order(branch.id, [{ productId: pizza.id, quantity: 1 }]))).orderId)).toEqual([]);
  });
});
