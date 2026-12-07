import { describe, it, expect } from "vitest";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { createLandingPage, getLandingForEditor, publishLanding, unpublishLanding, listLandingPages } from "./index";
import { landingStore } from "./test-helpers";

async function order(s: Awaited<ReturnType<typeof landingStore>>, landingPageId?: string) {
  const res = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 2, selectedOptionIds: [] }],
    landingPageId,
  });
  return getOrder(s.tenantId, res.orderId);
}

async function publishedLanding(s: Awaited<ReturnType<typeof landingStore>>, slug = "mug") {
  const id = await createLandingPage(s.tenantId, { productId: s.productId, slug }, s.audit);
  await publishLanding(s.tenantId, id, s.audit, (await getLandingForEditor(s.tenantId, id)).draft);
  return id;
}

describe("landing page orders (#239)", () => {
  it("an order placed on a published landing page records that page, with the same totals as any order", async () => {
    const s = await landingStore();
    const id = await publishedLanding(s);
    const attributed = await order(s, id);
    const plain = await order(s);
    expect(attributed.landingPageId).toBe(id);
    expect(plain.landingPageId).toBeNull();
    expect(attributed.total).toBe(plain.total);
    expect(attributed.subtotal).toBe(plain.subtotal);
  });

  it("an unknown, unpublished or other store's landing page is ignored — the order is still placed, unattributed", async () => {
    const s = await landingStore();
    const other = await landingStore();
    const theirs = await publishedLanding(other);
    const unpublished = await publishedLanding(s, "gone");
    await unpublishLanding(s.tenantId, unpublished, s.audit);
    expect((await order(s, theirs)).landingPageId).toBeNull();
    expect((await order(s, unpublished)).landingPageId).toBeNull();
    expect((await order(s, "00000000-0000-4000-8000-000000000000")).landingPageId).toBeNull();
  });

  it("the landing page list counts its orders", async () => {
    const s = await landingStore();
    const id = await publishedLanding(s);
    await order(s, id);
    await order(s, id);
    await order(s);
    expect((await listLandingPages(s.tenantId)).find((p) => p.id === id)?.orders).toBe(2);
  });
});
