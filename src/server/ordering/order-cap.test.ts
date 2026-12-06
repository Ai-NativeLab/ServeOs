import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { usageCounters } from "@/server/subscription/schema";
import { notifications } from "@/server/notifications/schema";
import { getUsage, incrementUsage, usagePeriodStart, QuotaExceededError } from "@/server/entitlements";
import { createBranch } from "@/server/branches/service";
import { createCategory, createProduct } from "@/server/catalog/service";
import { createStaff, deactivateStaff } from "@/server/auth/staff";
import { seedPosContext } from "@/server/pos/test-helpers";
import { placeOrder } from "./service";

// seedPosContext trials the Starter plan: 2000 orders a month, grace band to 2200.
const LIMIT = 2000;
const GRACE_LIMIT = 2200;

const shopperOrder = (branchId: string, productId: string) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Shopper", customerPhone: "01000000000",
  lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
});

describe("the monthly order cap", () => {
  it("never refuses a shopper's order, however far past the cap the merchant is", async () => {
    const { tenantId, branchId, productId } = await seedPosContext("owner");
    await incrementUsage(tenantId, "orders", GRACE_LIMIT + 500);

    const placed = await placeOrder(tenantId, shopperOrder(branchId, productId));

    expect(placed.orderId).toBeTruthy();
    expect((await getUsage(tenantId, "orders")).used).toBe(GRACE_LIMIT + 501);
  });

  it("tells the owner when an order takes the month to the cap", async () => {
    const { tenantId, branchId, productId } = await seedPosContext("owner");
    await incrementUsage(tenantId, "orders", LIMIT - 1);

    await placeOrder(tenantId, shopperOrder(branchId, productId));

    const alerts = await withTenant(tenantId, (tx) => tx.select().from(notifications)
      .where(and(eq(notifications.entityType, "usage"), eq(notifications.entityId, "orders"))));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toMatch(/reached this month's orders limit/i);
  });

  it("lets the merchant keep growing the store inside the grace band", async () => {
    const { tenantId } = await seedPosContext("owner");
    const { id: categoryId } = await createCategory(tenantId, { nameEn: "Extra", nameAr: "إضافي" });
    await incrementUsage(tenantId, "orders", GRACE_LIMIT - 1);
    await expect(createProduct(tenantId, { categoryId, nameEn: "Calzone", nameAr: "كالزوني", basePrice: "90" }))
      .resolves.toMatchObject({ nameEn: "Calzone" });
  });

  it("stops the merchant adding products and branches once the grace band is used up", async () => {
    const { tenantId } = await seedPosContext("owner");
    const { id: categoryId } = await createCategory(tenantId, { nameEn: "Extra", nameAr: "إضافي" });
    await incrementUsage(tenantId, "orders", GRACE_LIMIT);

    const refusals = await Promise.allSettled([
      createProduct(tenantId, { categoryId, nameEn: "Calzone", nameAr: "كالزوني", basePrice: "90" }),
      createBranch(tenantId, { name: "Second" }),
    ]);

    for (const r of refusals) {
      expect(r.status).toBe("rejected");
      const reason = (r as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(QuotaExceededError);
      expect((reason as QuotaExceededError).resource).toBe("orders");
    }
  });

  // Staff are how the merchant serves the orders it already has. Replacing
  // someone who left must never wait for next month, and nothing in the data
  // tells a replacement from a new hire — so staffing is governed by the plan's
  // staff limit alone, not by the order cap.
  it("still lets the merchant replace a departed staff member past the order cap", async () => {
    const { tenantId } = await seedPosContext("owner");
    const leaver = await createStaff(tenantId, { name: "Leaver", email: "leaver@cap.test", password: "pass1234", roleKey: "staff" });
    await incrementUsage(tenantId, "orders", GRACE_LIMIT + 50);
    await deactivateStaff(tenantId, leaver.id);

    await expect(createStaff(tenantId, { name: "Replacement", email: "new@cap.test", password: "pass1234", roleKey: "staff" }))
      .resolves.toMatchObject({ name: "Replacement" });
  });

  it("lifts the restriction when a new month starts", async () => {
    const { tenantId } = await seedPosContext("owner");
    // Any instant in the tenant's previous month keys last month's counter.
    const lastMonth = usagePeriodStart("Africa/Cairo", new Date(usagePeriodStart("Africa/Cairo").getTime() - 86_400_000));
    await db.insert(usageCounters).values({ tenantId, metric: "orders", periodStart: lastMonth, count: GRACE_LIMIT + 1 });
    await expect(createBranch(tenantId, { name: "Second" })).resolves.toMatchObject({ name: "Second" });
  });
});
