import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { getCheckoutPricing, setVatEnabled } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, transitionStatus, cancelOrderByToken } from "@/server/ordering/service";
import { orders, orderItems } from "@/server/ordering/schema";
import { recordSale } from "@/server/pos/record-sale";
import { issueRefund } from "@/server/pos/refund";
import { seedPosContext } from "@/server/pos/test-helpers";
import { createPromotion } from "./service";
import { promotions, orderPromotions } from "./schema";

// Review #5: a use is given back when the MERCHANT (or the shopper, before it
// is confirmed) cancels or rejects the order before fulfilment — a POS sale
// is voided the same way. A refund after fulfilment never gives it back.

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
  await setVatEnabled(t.id, false);
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Staff", email: `${slug}@x.com`, status: "active" }).returning();
  return { t, branch, pizza, staff };
}

const usage = async (tenantId: string, id: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(promotions).where(eq(promotions.id, id))))[0].usageCount;

describe("releasing a coupon's use (review #5)", () => {
  for (const to of ["cancelled", "rejected"] as const) {
    it(`gives a customer's one-use code back when the merchant marks the order ${to}`, async () => {
      const { t, branch, pizza, staff } = await setup(`release-${to}`);
      const promo = await createPromotion(t.id, { nameEn: "Once", code: "ONCEONLY", type: "fixed", value: "10", usageLimit: 1, perCustomerLimit: 1 }, audit);
      const order = { branchId: branch.id, fulfillmentType: "pickup" as const, customerName: "Mona", customerPhone: "01012345678", lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }], couponCode: "ONCEONLY" };
      const first = await placeOrder(t.id, order);
      expect(await usage(t.id, promo.id)).toBe(1);

      await transitionStatus(t.id, first.orderId, to, staff.id);
      expect(await usage(t.id, promo.id)).toBe(0);
      const [row] = await withTenant(t.id, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, first.orderId)));
      expect(row.releasedAt).not.toBeNull();
      const actions = (await withTenant(t.id, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
      expect(actions).toContain("promotion.use_released");

      // The same customer can use it again — both limits are free once more.
      await expect(placeOrder(t.id, order)).resolves.toBeTruthy();
      expect(await usage(t.id, promo.id)).toBe(1);
    });
  }

  it("gives the use back when the shopper cancels a pending order", async () => {
    const { t, branch, pizza } = await setup("release-shopper");
    const promo = await createPromotion(t.id, { nameEn: "Once", code: "ONCEONLY", type: "fixed", value: "10", usageLimit: 1 }, audit);
    const res = await placeOrder(t.id, { branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678", lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }], couponCode: "ONCEONLY" });
    const [o] = await withTenant(t.id, (tx) => tx.select().from(orders).where(eq(orders.id, res.orderId)));
    await cancelOrderByToken(t.id, o.statusToken!);
    expect(await usage(t.id, promo.id)).toBe(0);
  });

  it("gives the use back when a POS sale is voided, but never on a refund", async () => {
    const { ctx, tenantId, productId, managerId } = await seedPosContext("owner");
    const promo = await createPromotion(tenantId, { nameEn: "Ten", code: "TILLTEN", type: "fixed", value: "10", channels: ["pos"] }, audit);
    const total = computeCartTotals(await getCheckoutPricing(tenantId), [{ unitPrice: 90, quantity: 1 }], 0).total;
    const sale = () => recordSale(ctx, {
      clientOrderId: crypto.randomUUID(), lines: [{ productId, quantity: 1, selectedOptionIds: [] }], couponCode: "TILLTEN",
      expectedTotal: total, payments: [{ clientPaymentId: crypto.randomUUID(), method: "card", amount: total }],
    });

    const refunded = await sale();
    const [item] = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, refunded.orderId)));
    await issueRefund({ tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, permissions: [...ctx.permissions] }, {
      orderId: refunded.orderId, kind: "full", lines: [{ orderItemId: item.id, quantity: 1, amount: Number(item.lineTotal), restock: false }],
      payments: [{ method: "card", amount: total }], reasonCode: "customer_changed_mind", clientRefundId: crypto.randomUUID(),
    });
    expect(await usage(tenantId, promo.id)).toBe(1);

    const voided = await sale();
    expect(await usage(tenantId, promo.id)).toBe(2);
    await transitionStatus(tenantId, voided.orderId, "cancelled", managerId);
    expect(await usage(tenantId, promo.id)).toBe(1);
  });
});
