import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { products } from "@/server/catalog/schema";
import { deleteProduct } from "@/server/catalog/service";
import { placeOrder, getOrder } from "@/server/ordering/service";
import {
  createLandingPage, getLandingForEditor, publishLanding, revertLanding, duplicateLanding, listLandingPages,
  getPublishedLanding, getLandingDraftBySlug, LandingPrescriptionProductError, LandingNeedsProductError,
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

describe("deleting the product (#239)", () => {
  it("unpublishes and keeps its landing pages, audited, listed as needing a product; orders keep the page id", async () => {
    const s = await landingStore();
    const id = await live(s);
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], landingPageId: id,
    });
    await deleteProduct(s.tenantId, s.productId, s.audit);

    expect(await getPublishedLanding(s.tenantId, "mug")).toBeNull();
    const [row] = await listLandingPages(s.tenantId);
    expect(row).toMatchObject({ id, slug: "mug", status: "draft", blocked: "needs_product", orders: 1 });
    expect((await getLandingForEditor(s.tenantId, id)).productId).toBeNull();
    expect((await getOrder(s.tenantId, placed.orderId)).landingPageId).toBe(id);
    const events = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, s.tenantId), eq(auditEvents.action, "landing.product_removed"))));
    expect(events).toHaveLength(1);
    expect(events[0].entityId).toBe(id);
    // Nothing to bring back without a product.
    await expect(publishLanding(s.tenantId, id, s.audit)).rejects.toBeInstanceOf(LandingNeedsProductError);
    await expect(revertLanding(s.tenantId, id, s.audit)).rejects.toThrow();
  });
});
