import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orderItems } from "@/server/ordering/schema";
import { placeOrder } from "@/server/ordering/service";
import { createBranch, updateBranchOrdering } from "@/server/branches/service";
import { plans } from "@/server/subscription/schema";
import { db } from "@/db/client";
import { getTenantById } from "@/server/tenancy";
import { lastWhatsappCart } from "@/server/whatsapp/reorder";
import { orders } from "@/server/ordering/schema";
import {
  getPublishedMenu, listProducts, updateProduct, deleteProduct, createProduct, deleteCategory, listCategories,
} from "./service";
import { archiveProduct, restoreProduct, listArchivedProducts, productHasSales } from "./archive";
import { CategoryNotEmptyError, ProductArchivedError, ProductHasHistoryError } from "./errors";
import { seedCatalogTenant, seedProduct } from "./test-fixtures";

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

async function sellable() {
  const ctx = await seedCatalogTenant();
  const branch = await createBranch(ctx.tenantId, { name: "Main" });
  await updateBranchOrdering(ctx.tenantId, branch.id, { acceptingOrders: true, openingHours: [] });
  const p = await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: "Tea", nameAr: "شاي" });
  await updateProduct(ctx.tenantId, p.id, { isPublished: true });
  return { ...ctx, branch, p };
}

async function sell(tenantId: string, branchId: string, productId: string) {
  return placeOrder(tenantId, {
    branchId, fulfillmentType: "pickup", customerName: "Ahmed Ali", customerPhone: "01012345678",
    lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
  });
}

describe("archive instead of hard delete", () => {
  it("archiving hides the product from the published menu (storefront, POS, WhatsApp) and unpublishes it", async () => {
    const { tenantId, p, audit } = await sellable();
    expect((await getPublishedMenu(tenantId)).categories[0].products).toHaveLength(1);
    const archived = await archiveProduct(tenantId, p.id, audit);
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.isPublished).toBe(false);
    expect((await getPublishedMenu(tenantId)).categories.flatMap((c) => c.products)).toHaveLength(0);
    expect(await events(tenantId, "catalog.product.archived")).toHaveLength(1);
  });

  it("a live order for an archived product is refused", async () => {
    const { tenantId, branch, p } = await sellable();
    await archiveProduct(tenantId, p.id);
    await expect(sell(tenantId, branch.id, p.id)).rejects.toThrow(/unavailable/);
  });

  it("keeps history: the sold product's order lines still resolve to the product row", async () => {
    const { tenantId, branch, p } = await sellable();
    const sale = await sell(tenantId, branch.id, p.id);
    await archiveProduct(tenantId, p.id);
    const lines = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, sale.orderId)));
    expect(lines).toHaveLength(1);
    expect(lines[0].productId).toBe(p.id);
    expect(await listArchivedProducts(tenantId)).toEqual([expect.objectContaining({ id: p.id })]);
  });

  it("WhatsApp reorder drops an archived product", async () => {
    const { tenantId, branch, p } = await sellable();
    const sale = await sell(tenantId, branch.id, p.id);
    await withTenant(tenantId, (tx) => tx.update(orders).set({ channel: "whatsapp", customerPhone: "+201012345678" }).where(eq(orders.id, sale.orderId)));
    expect(await lastWhatsappCart(tenantId, "201012345678")).toHaveLength(1);
    await archiveProduct(tenantId, p.id);
    // Even if something republishes the row behind the service's back.
    await withTenant(tenantId, (tx) => tx.execute(`UPDATE products SET is_published = true WHERE id = '${p.id}'`));
    expect(await lastWhatsappCart(tenantId, "201012345678")).toEqual([]);
    expect((await getPublishedMenu(tenantId)).categories.flatMap((c) => c.products)).toHaveLength(0);
  });

  it("the active list excludes archived products; restore brings one back as a draft", async () => {
    const { tenantId, p, audit } = await sellable();
    await archiveProduct(tenantId, p.id, audit);
    expect(await listProducts(tenantId)).toHaveLength(0);
    const restored = await restoreProduct(tenantId, p.id, audit);
    expect(restored.archivedAt).toBeNull();
    expect(restored.isPublished).toBe(false);
    expect(await listProducts(tenantId)).toHaveLength(1);
    expect(await listArchivedProducts(tenantId)).toHaveLength(0);
    expect(await events(tenantId, "catalog.product.restored")).toHaveLength(1);
  });

  it("an archived product cannot be published until restored", async () => {
    const { tenantId, p } = await sellable();
    await archiveProduct(tenantId, p.id);
    await expect(updateProduct(tenantId, p.id, { isPublished: true })).rejects.toBeInstanceOf(ProductArchivedError);
    // Other edits to an archived product (e.g. a typo) are fine.
    await updateProduct(tenantId, p.id, { nameEn: "Black tea" });
  });

  it("hard delete is refused for a product that was ever sold, allowed for one that never was", async () => {
    const { tenantId, branch, p, category, audit } = await sellable();
    await sell(tenantId, branch.id, p.id);
    expect(await productHasSales(tenantId, p.id)).toBe(true);
    await expect(deleteProduct(tenantId, p.id, audit)).rejects.toBeInstanceOf(ProductHasHistoryError);

    const unsold = await seedProduct(tenantId, category.id, { nameEn: "New" });
    expect(await productHasSales(tenantId, unsold.id)).toBe(false);
    await deleteProduct(tenantId, unsold.id, audit);
    expect((await listProducts(tenantId)).map((x) => x.id)).toEqual([p.id]);
  });

  it("archived products do not count toward the plan's product quota; restore re-checks it", async () => {
    const ctx = await seedCatalogTenant({ plan: "basic" });
    const tenant = await getTenantById(ctx.tenantId);
    expect(tenant).toBeTruthy();
    const [plan] = await db.select().from(plans).where(eq(plans.key, "basic"));
    const limit = plan.limits.products;
    // Fill the quota with cheap rows, then archive one and create again.
    const made = [];
    for (let i = 0; i < limit; i++) made.push(await seedProduct(ctx.tenantId, ctx.category.id, { nameEn: `P${i}` }));
    await expect(createProduct(ctx.tenantId, { nameEn: "X", nameAr: "س", basePrice: "1", categoryId: ctx.category.id })).rejects.toThrow();
    await archiveProduct(ctx.tenantId, made[0].id);
    await createProduct(ctx.tenantId, { nameEn: "X", nameAr: "س", basePrice: "1", categoryId: ctx.category.id });
    await expect(restoreProduct(ctx.tenantId, made[0].id)).rejects.toThrow();
  }, 120_000);

  it("cannot archive another tenant's product", async () => {
    const a = await sellable();
    const b = await seedCatalogTenant();
    await expect(archiveProduct(b.tenantId, a.p.id)).rejects.toThrow();
    expect((await getPublishedMenu(a.tenantId)).categories.flatMap((c) => c.products)).toHaveLength(1);
  });

  it("a category holding only archived products is not deleted, and the refusal says they are archived (review #7)", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await archiveProduct(tenantId, p.id);
    const err = await deleteCategory(tenantId, category.id).catch((e) => e);
    expect(err).toBeInstanceOf(CategoryNotEmptyError);
    expect(err).toMatchObject({ live: 0, archived: 1 });
    expect(err.messageFor("en")).toMatch(/1 archived product/);
    expect(err.messageFor("en")).toMatch(/Archived/);
    expect(err.messageFor("ar")).toMatch(/مؤرشف/);
    expect((await listCategories(tenantId)).map((c) => c.id)).toContain(category.id);

    // Once the archived product is permanently deleted (never sold), the category can go.
    await deleteProduct(tenantId, p.id);
    await deleteCategory(tenantId, category.id);
    expect(await listCategories(tenantId)).toHaveLength(0);
  });
});
