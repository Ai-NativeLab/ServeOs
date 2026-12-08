import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import {
  createLandingPage, getLandingForEditor, publishLanding, duplicateLanding, listLandingPages,
  getPublishedLanding, getLandingDraftBySlug, LandingPrescriptionProductError,
} from "./index";
import { landingStore } from "./test-helpers";

async function live(s: Awaited<ReturnType<typeof landingStore>>, slug = "mug") {
  const id = await createLandingPage(s.tenantId, { productId: s.productId, slug }, s.audit);
  await publishLanding(s.tenantId, id, s.audit, (await getLandingForEditor(s.tenantId, id)).draft);
  return id;
}
async function makePrescriptionOnly(tenantId: string, productId: string) {
  await withTenant(tenantId, (tx) => tx.update(products).set({ requiresPrescription: true }).where(eq(products.id, productId)));
}

describe("prescription-only medicines (#239)", () => {
  it("a landing page cannot be created for a prescription-only product", async () => {
    const s = await landingStore();
    await makePrescriptionOnly(s.tenantId, s.productId);
    await expect(createLandingPage(s.tenantId, { productId: s.productId, slug: "rx" }, s.audit)).rejects.toBeInstanceOf(LandingPrescriptionProductError);
    expect(await listLandingPages(s.tenantId)).toEqual([]);
  });

  it("a live page whose product becomes prescription-only stops being served, live and in preview, and cannot be republished or copied", async () => {
    const s = await landingStore();
    const id = await live(s);
    await makePrescriptionOnly(s.tenantId, s.productId);
    expect(await getPublishedLanding(s.tenantId, "mug")).toBeNull();
    expect(await getLandingDraftBySlug(s.tenantId, "mug")).toBeNull();
    await expect(publishLanding(s.tenantId, id, s.audit)).rejects.toBeInstanceOf(LandingPrescriptionProductError);
    await expect(duplicateLanding(s.tenantId, id, s.audit)).rejects.toBeInstanceOf(LandingPrescriptionProductError);
    expect((await listLandingPages(s.tenantId))[0]).toMatchObject({ id, blocked: "prescription" });
  });
});
