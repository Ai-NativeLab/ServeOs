import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { createBranch } from "@/server/branches/service";
import type { AuditActorInput } from "@/server/audit/service";

/** Test setup: an active retail store on Starter with one published product and one branch. */
let n = 0;
export async function landingStore() {
  const [t] = await db.insert(tenants).values({ slug: `lp-${n++}`, name: "Mugs", country: "EG", status: "active", vertical: "retail" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `lp-${n}@x.com`, status: "active" }).returning();
  const cat = await createCategory(t.id, { nameEn: "Kitchen", nameAr: "مطبخ" });
  const product = await createProduct(t.id, { categoryId: cat.id, nameEn: "Clay mug", nameAr: "كوب فخار", basePrice: "150" });
  await updateProduct(t.id, product.id, { isPublished: true });
  const branch = await createBranch(t.id, { name: "Main" });
  const audit: AuditActorInput = {
    actorUserId: u.id, actorType: "user", roleKey: "owner",
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
  };
  return { tenantId: t.id, slug: t.slug, productId: product.id, branchId: branch.id, audit, userId: u.id };
}

