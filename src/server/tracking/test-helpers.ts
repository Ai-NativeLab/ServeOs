import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";

/** A live store with one branch accepting orders and one published product. */
export async function seedTrackingStore(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active", currency: "EGP" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  await updateBranchOrdering(t.id, branch.id, { acceptingOrders: true, openingHours: [] });
  const cat = await createCategory(t.id, { nameEn: "Pizza", nameAr: "بيتزا" });
  const pizza = await createProduct(t.id, { nameEn: "Margherita", nameAr: "مارجريتا", basePrice: "100", categoryId: cat.id });
  await updateProduct(t.id, pizza.id, { isPublished: true });
  return { tenant: t, branch, pizza };
}

export const webOrder = (branchId: string, productId: string) => ({
  branchId, fulfillmentType: "pickup" as const, customerName: "Ahmed", customerPhone: "01012345678",
  customerEmail: " Ahmed@Example.com ",
  lines: [{ productId, quantity: 2, selectedOptionIds: [] }],
});
