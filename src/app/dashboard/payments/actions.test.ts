import { describe, it, expect, vi } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { placeOrder, transitionStatus, getOrder, confirmOrderPayment } from "@/server/ordering/service";
import { upsertOfflineMethod } from "@/server/payments/offline/methods";
import { confirmOrderPaymentAction, rejectOrderPaymentAction } from "./actions";

// Mock requireDashboardUser to return our test user and tenant
let currentMockUser: { tenantId: string; user: { id: string }; roleKeys: string[] } | null = null;

vi.mock("@/server/auth/dashboard-context", () => ({
  requireDashboardUser: async () => {
    if (!currentMockUser) throw new Error("No mock user set");
    return currentMockUser;
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({
    slug, name: "Pay Test", country: "EG", vertical: "restaurant",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  await upsertOfflineMethod(t.id, { type: "vodafone_cash", label: "Vodafone Cash", enabled: true, payToDetail: "01000000000" });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "طعام" });
  const prod = await createProduct(t.id, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "100.00", categoryId: cat.id });
  await updateProduct(t.id, prod.id, { isPublished: true });
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Staff", email: `staff-${slug}@test.com`, status: "active" }).returning();

  return { tenantId: t.id, branchId: branch.id, productId: prod.id, userId: staff.id };
}

describe("payments actions error handling (Issue #171)", () => {
  it("rejectOrderPaymentAction returns domain error object instead of throwing when order is completed", async () => {
    const { tenantId, branchId, productId, userId } = await seed("act-1");
    currentMockUser = { tenantId, user: { id: userId }, roleKeys: ["owner"] };

    const res = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Test", customerPhone: "01012345678",
      paymentMethod: "vodafone_cash", paymentReference: "VF-12345",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });

    // Advance order to completed. #165: resolve the offline payment first -`n    // an unverified payment can no longer reach completed.
    await transitionStatus(tenantId, res.orderId, "confirmed", userId);
    await confirmOrderPayment(tenantId, res.orderId, userId);
    await transitionStatus(tenantId, res.orderId, "preparing", userId);
    await transitionStatus(tenantId, res.orderId, "ready", userId);
    await transitionStatus(tenantId, res.orderId, "completed", userId);

    const fd = new FormData();
    fd.append("reason", "no transfer found");

    // Must NOT throw; must return error object for ToastForm
    const actionResult = await rejectOrderPaymentAction(res.orderId, fd);
    expect(actionResult).toBeDefined();
    expect(actionResult?.error).toBeDefined();
    expect(typeof actionResult?.error).toBe("string");
    expect(actionResult?.error.length).toBeGreaterThan(0);

    const order = await getOrder(tenantId, res.orderId);
    expect(order?.status).toBe("completed");
    // #165: the payment had to be resolved (paid) before the order could
    // complete; rejecting afterwards must still refuse without touching it.
    expect(order?.paymentStatus).toBe("paid");
  });

  it("confirmOrderPaymentAction succeeds on pending payment and updates paymentStatus", async () => {
    const { tenantId, branchId, productId, userId } = await seed("act-2");
    currentMockUser = { tenantId, user: { id: userId }, roleKeys: ["owner"] };

    const res = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Test", customerPhone: "01012345678",
      paymentMethod: "vodafone_cash", paymentReference: "VF-12345",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });

    const actionResult = await confirmOrderPaymentAction(res.orderId);
    expect(actionResult).toBeUndefined();

    const order = await getOrder(tenantId, res.orderId);
    expect(order?.paymentStatus).toBe("paid");
  });
});

describe("confirming a payment after the order was edited (#227 review)", () => {
  it("refuses until the confirmer ticks that the transfer was re-checked against the new total", async () => {
    const { tenantId, branchId, productId, userId } = await seed("act-reverify");
    currentMockUser = { tenantId, user: { id: userId }, roleKeys: ["owner"] };
    const res = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Test", customerPhone: "01012345678",
      paymentMethod: "vodafone_cash", paymentReference: "VF-1", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    const { editOrder } = await import("@/server/ordering/edit");
    const line = (await getOrder(tenantId, res.orderId)).items[0].id;
    await editOrder(tenantId, res.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, { actorUserId: userId });

    const refused = await confirmOrderPaymentAction(res.orderId, new FormData());
    expect(refused?.error).toMatch(/sent for 114\.00.*now 228\.00/);
    expect((await getOrder(tenantId, res.orderId)).paymentStatus).toBe("pending_verification");

    const fd = new FormData();
    fd.append("reverifiedTotal", "on");
    expect(await confirmOrderPaymentAction(res.orderId, fd)).toBeUndefined();
    expect((await getOrder(tenantId, res.orderId)).paymentStatus).toBe("paid");
  });
});
