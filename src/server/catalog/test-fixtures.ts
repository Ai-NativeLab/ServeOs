import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import type { AuditActorInput } from "@/server/audit/service";
import type { VerticalId } from "@/server/verticals";
import { createCategory, createProduct } from "./service";

let seq = 0;

/** A trial tenant with an owner, a category and the audit actor for that owner. */
export async function seedCatalogTenant(opts: { vertical?: VerticalId; plan?: "basic" | "pro" | "enterprise" } = {}) {
  const n = seq++;
  const [t] = await db.insert(tenants)
    .values({ slug: `cat-fx-${Date.now().toString(36)}-${n}`, name: "Fixture Store", country: "EG", vertical: opts.vertical ?? "restaurant" })
    .returning();
  await seedDefaultPlans();
  await startTrial(t.id, opts.plan ?? "pro");
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `owner-${n}-${t.id.slice(0, 6)}@x.com`, status: "active" }).returning();
  const audit: AuditActorInput = {
    actorUserId: u.id, actorType: "user", roleKey: "owner",
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
  };
  const category = await createCategory(t.id, { nameEn: "Mains", nameAr: "رئيسي" }, audit);
  return { tenant: t, tenantId: t.id, userId: u.id, audit, category };
}

export async function seedProduct(
  tenantId: string, categoryId: string,
  input: Partial<Parameters<typeof createProduct>[1]> = {},
) {
  return createProduct(tenantId, { nameEn: "Item", nameAr: "صنف", basePrice: "10", categoryId, ...input });
}
