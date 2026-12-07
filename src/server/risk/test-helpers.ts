import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { users } from "@/server/auth/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import type { PlaceOrderInput } from "@/server/ordering/service";

/** A trading EG store with one published product and a staff user (G6 tests). */
export async function seedProtectionStore(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "Store", country: "EG", timezone: "Africa/Cairo" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const pie = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "50", categoryId: cat.id });
  await updateProduct(t.id, pie.id, { isPublished: true });
  const [staff] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `o-${slug}@x.com`, status: "active" }).returning();
  const audit = { fingerprint: emptyFingerprint(), actorUserId: staff.id, actorType: "user" as const };
  const order = (over: Partial<PlaceOrderInput> = {}): PlaceOrderInput => ({
    branchId: branch.id, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    lines: [{ productId: pie.id, quantity: 1, selectedOptionIds: [] }], ...over,
  });
  return { t, branch, pie, staff, audit, order };
}

export async function auditActions(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
  return rows;
}
