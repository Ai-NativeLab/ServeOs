import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { orders, type NewOrder } from "./schema";

/**
 * Test fixtures for the order-operations suites (G7). Not imported by
 * production code.
 */

export type OrderingFixture = {
  tenantId: string; branchId: string; categoryId: string; productId: string; userId: string;
};

/** A tenant that can take orders: plan, an open branch, one published product
 *  at 100.00, and one active staff user (audit actor FK needs a real row). */
export async function seedOrderingTenant(
  slug: string,
  opts: { country?: string; vertical?: "restaurant" | "retail" | "pharmacy" | "timber"; name?: string } = {},
): Promise<OrderingFixture> {
  const [t] = await db.insert(tenants).values({
    slug, name: opts.name ?? "Test Store", country: opts.country ?? "EG",
    ...(opts.vertical ? { vertical: opts.vertical } : {}),
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Food", nameAr: "طعام" });
  const prod = await createProduct(t.id, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "100.00", categoryId: cat.id });
  await updateProduct(t.id, prod.id, { isPublished: true });
  const userId = await seedStaffUser(t.id, "staff", "Staff");
  return { tenantId: t.id, branchId: branch.id, categoryId: cat.id, productId: prod.id, userId };
}

/** An active user holding one role in the tenant. */
export async function seedStaffUser(
  tenantId: string, roleKey: "owner" | "manager" | "staff" | "pharmacist", name: string,
  opts: { status?: string } = {},
): Promise<string> {
  const [user] = await db.insert(users).values({
    tenantId, name, email: `${roleKey}-${randomUUID().slice(0, 8)}@test.com`, status: opts.status ?? "active",
  }).returning({ id: users.id });
  const [existing] = await db.select({ id: roles.id }).from(roles)
    .where(andRole(tenantId, roleKey)).limit(1);
  const roleId = existing?.id
    ?? (await db.insert(roles).values({ tenantId, key: roleKey, name: roleKey }).returning({ id: roles.id }))[0].id;
  await db.insert(userRoles).values({ userId: user.id, roleId });
  return user.id;
}

function andRole(tenantId: string, key: string) {
  return and(eq(roles.tenantId, tenantId), eq(roles.key, key));
}

/**
 * Inserts order rows directly — for list/search tests that need hundreds of
 * orders with controlled fields, where `placeOrder` per row would be minutes
 * of catalog work irrelevant to what is being tested. Order numbers continue
 * from `startNumber`.
 */
export async function insertOrders(
  f: Pick<OrderingFixture, "tenantId" | "branchId">,
  rows: Array<Partial<NewOrder>>,
  startNumber = 1,
): Promise<string[]> {
  const values: NewOrder[] = rows.map((r, i) => ({
    tenantId: f.tenantId, branchId: f.branchId, orderNumber: startNumber + i,
    fulfillmentType: "pickup", customerName: `Customer ${startNumber + i}`, customerPhone: "01012345678",
    subtotal: "100.00", vatRateSnapshot: "14.00", vatAmount: "14.00", total: "114.00",
    statusToken: randomUUID(),
    ...r,
  }));
  const inserted = await withTenant(f.tenantId, (tx) => tx.insert(orders).values(values).returning({ id: orders.id, orderNumber: orders.orderNumber }));
  // RETURNING order is not promised to follow VALUES order — pair by number.
  const byNumber = new Map(inserted.map((r) => [r.orderNumber, r.id]));
  return values.map((v) => byNumber.get(v.orderNumber)!);
}
