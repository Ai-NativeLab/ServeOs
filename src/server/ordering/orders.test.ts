import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { placeOrder, getOrderByToken, getOrder, listOrders, transitionStatus, markPaid, pendingOrderCount, ordersThisMonthCount } from "./service";
import { InvalidTransitionError } from "./errors";
import { withTenant } from "@/db/with-tenant";
import { orders } from "./schema";
import { eq } from "drizzle-orm";

async function setup(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const prod = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, prod.id, { isPublished: true });
  const order = await placeOrder(t.id, { branchId: branch.id, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678", lines: [{ productId: prod.id, quantity: 1, selectedOptionIds: [] }] });
  // A real staff row: audit_events.actor_user_id is FK-constrained to users, so
  // status transitions must record an actor that actually exists.
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Staff", email: `staff-${slug}@x.com`, status: "active" }).returning();
  return { t, branch, pizza: prod, order, userId: staff.id };
}

describe("orders queries + transitions", () => {
  it("records a whatsapp order on the whatsapp channel", async () => {
    const { t, branch, pizza } = await setup("o-wa");
    const res = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: "01012345678",
      channel: "whatsapp", lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    });
    const [row] = await withTenant(t.id, (tx) =>
      tx.select().from(orders).where(eq(orders.id, res.orderId)));
    expect(row.channel).toBe("whatsapp");
  });

  it("stores the checkout field answers with their labels, and none when there are none (#226)", async () => {
    const { t, branch, pizza, order } = await setup("o-answers");
    const answers = [{ key: "phone2" as const, labelEn: "Second phone", labelAr: "رقم هاتف آخر", value: "01112345678" }];
    const res = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      checkoutAnswers: answers, lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    });
    expect((await getOrder(t.id, res.orderId)).checkoutAnswers).toEqual(answers);
    expect((await getOrder(t.id, order.orderId)).checkoutAnswers).toBeNull();
  });

  it("getOrderByToken returns the order with items and computed total", async () => {
    const { t, order } = await setup("o1");
    const found = await getOrderByToken(t.id, order.statusToken);
    expect(found?.orderNumber).toBe(1);
    expect(found?.items).toHaveLength(1);
    expect(Number(found?.total)).toBeCloseTo(114); // 100 + 14% VAT, pickup
  });

  it("getOrderByToken returns null for unknown token", async () => {
    const { t } = await setup("o2");
    expect(await getOrderByToken(t.id, "nope")).toBeNull();
  });

  it("legal transition pending→confirmed writes a status event", async () => {
    const { t, order, userId } = await setup("o3");
    await transitionStatus(t.id, order.orderId, "confirmed", userId);
    const detail = await getOrder(t.id, order.orderId);
    expect(detail.status).toBe("confirmed");
    expect(detail.events.map((e) => e.toStatus)).toContain("confirmed");
  });

  it("illegal transition throws", async () => {
    const { t, order, userId } = await setup("o4");
    await expect(transitionStatus(t.id, order.orderId, "completed", userId)).rejects.toThrow(InvalidTransitionError);
  });

  it("cancel records the reason", async () => {
    const { t, order, userId } = await setup("o5");
    const cancelled = await transitionStatus(t.id, order.orderId, "cancelled", userId, "out of stock");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelReason).toBe("out of stock");
  });

  it("markPaid flips payment independently of status", async () => {
    const { t, order, userId } = await setup("o6");
    const paid = await markPaid(t.id, order.orderId, userId);
    expect(paid.paymentStatus).toBe("paid");
    expect(paid.status).toBe("pending");
  });

  it("listOrders + pendingOrderCount", async () => {
    const { t } = await setup("o7");
    const list = await listOrders(t.id, {});
    expect(list).toHaveLength(1);
    expect(await pendingOrderCount(t.id)).toBe(1);
  });

  it("ordersThisMonthCount counts orders placed in the current billing period", async () => {
    const { t } = await setup("o8");
    expect(await ordersThisMonthCount(t.id)).toBe(1);
  });

  it("cancelOrderByToken cancels a pending order and records the event", async () => {
    const { t, branch, pizza } = await setup("cx1");
    const placed = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
      lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    });
    const { cancelOrderByToken, getOrder } = await import("./service");
    const cancelled = await cancelOrderByToken(t.id, placed.statusToken);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancelReason).toBe("cancelled_by_customer");
    const detail = await getOrder(t.id, placed.orderId);
    const evt = detail.events.find((e) => e.toStatus === "cancelled");
    expect(evt).toBeDefined();
    expect(evt!.changedByUserId).toBeNull();
    expect(evt!.reason).toBe("cancelled_by_customer");
  });

  it("cancelOrderByToken rejects a non-pending order", async () => {
    const { t, branch, pizza, userId } = await setup("cx2");
    const { InvalidTransitionError } = await import("./errors");
    const placed = await placeOrder(t.id, {
      branchId: branch.id, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
      lines: [{ productId: pizza.id, quantity: 1, selectedOptionIds: [] }],
    });
    const { cancelOrderByToken, transitionStatus } = await import("./service");
    await transitionStatus(t.id, placed.orderId, "confirmed", userId);
    await expect(cancelOrderByToken(t.id, placed.statusToken)).rejects.toThrow(InvalidTransitionError);
  });

  it("cancelOrderByToken 404s an unknown token", async () => {
    const { t } = await setup("cx3");
    const { cancelOrderByToken } = await import("./service");
    const { OrderNotFoundError } = await import("./errors");
    await expect(cancelOrderByToken(t.id, "no-such-token")).rejects.toThrow(OrderNotFoundError);
  });
});
