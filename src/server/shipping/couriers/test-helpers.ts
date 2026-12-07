import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { branches } from "@/server/branches/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { registerTenant } from "@/server/onboarding";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { createShippingZone } from "@/server/shipping";
import { FakeCourier } from "./fake";

/** A per-run credentials key; tests never depend on the developer's .env. */
export function useCourierKey(): void {
  process.env.COURIER_CREDENTIALS_KEY = randomBytes(32).toString("base64");
  FakeCourier.reset();
}

export const zoneInput = {
  nameEn: "Cairo & Giza", nameAr: "القاهرة والجيزة", areas: ["Cairo", "Giza"],
  fee: "50", freeShippingThreshold: null, etaMinDays: 2, etaMaxDays: 4,
};

/** Register an online store (shipping on, premises off) with one published product and a zone. */
export async function onlineStore(slug: string) {
  await seedDefaultPlans();
  const { tenantId, ownerUserId } = await registerTenant({
    restaurantName: "Nile Threads", slug, country: "EG", ownerName: "Mona",
    email: `${slug}@example.com`, password: "correcthorse", vertical: "online_store",
  });
  const [branch] = await withTenant(tenantId, (tx) => tx.select().from(branches).where(eq(branches.tenantId, tenantId)));
  const cat = await createCategory(tenantId, { nameEn: "Shirts", nameAr: "قمصان" });
  const shirt = await createProduct(tenantId, { nameEn: "Linen shirt", nameAr: "قميص كتان", basePrice: "400", categoryId: cat.id });
  await updateProduct(tenantId, shirt.id, { isPublished: true });
  const zone = await createShippingZone(tenantId, zoneInput);
  return { tenantId, ownerId: ownerUserId, branch, shirt, zone };
}
