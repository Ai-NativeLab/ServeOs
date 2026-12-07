import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { setVatEnabled } from "@/server/tenancy/settings";
import { customers } from "@/server/customers/schema";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { DEFAULT_LOYALTY_RULES, type LoyaltyRules } from "@/lib/loyalty";
import { updateLoyaltyProgram } from "./program";
import { loyaltyLedger } from "./schema";

/** A live web store with one 100.00 product, VAT off so totals read as plain sums. */
export async function seedLoyaltyStore(slug: string, rules: Partial<LoyaltyRules> | null = { creditEnabled: true, pointsEnabled: true }) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const product = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, product.id, { isPublished: true });
  await setVatEnabled(t.id, false);
  const [owner] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `${slug}-owner@x.com`, status: "active" }).returning();
  const actor = { tenantId: t.id, actorUserId: owner.id, permissions: ROLE_PERMISSIONS.owner };
  if (rules) await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, ...rules });
  return { tenantId: t.id, branchId: branch.id, productId: product.id, owner, actor };
}

/** A registered customer whose phone is (or is not) verified. */
export async function seedCustomer(tenantId: string, phone: string, opts: { verified: boolean } = { verified: true }) {
  const [c] = await withTenant(tenantId, (tx) => tx.insert(customers).values({
    tenantId, name: "Mona", email: `${phone}@x.com`, phone, passwordHash: "x",
    phoneVerifiedAt: opts.verified ? new Date() : null,
  }).returning());
  return c;
}

export const webOrder = (branchId: string, productId: string, quantity = 1, extra: Record<string, unknown> = {}) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Mona", customerPhone: "01012345678",
  lines: [{ productId, quantity, selectedOptionIds: [] }], ...extra,
});

export async function ledgerFor(tenantId: string, orderId?: string) {
  return withTenant(tenantId, (tx) => orderId
    ? tx.select().from(loyaltyLedger).where(eq(loyaltyLedger.orderId, orderId))
    : tx.select().from(loyaltyLedger));
}
