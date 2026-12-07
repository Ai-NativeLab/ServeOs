import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { createBranch } from "@/server/branches/service";
import { branchProductAvailability } from "./schema";
import { createCategory, getProduct, setBranchAvailability, updateProduct, getPublishedMenu } from "./service";
import { archiveProduct } from "./archive";
import { upsertVariant } from "./variants";
import { getCatalogVersion } from "./version";
import { previewBulkEdit, applyBulkEdit, BulkEditError, MAX_BULK_PRODUCTS } from "./bulk";
import { seedCatalogTenant, seedProduct } from "./test-fixtures";

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

describe("bulk edit", () => {
  it("previews a percentage price change per product without writing anything", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id, { basePrice: "19.99" });
    const b = await seedProduct(tenantId, category.id, { basePrice: "10.50" });
    const preview = await previewBulkEdit(tenantId, [a.id, b.id], { field: "price", mode: "percent", value: 10 });
    expect(preview.rows.map((r) => [r.before, r.after, r.error])).toEqual([["19.99", "21.99", null], ["10.50", "11.55", null]]);
    expect(preview.errorCount).toBe(0);
    expect((await getProduct(tenantId, a.id)).basePrice).toBe("19.99");
  });

  it("applies with exactly one audit event per product and one catalog bump", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id, { basePrice: "20" });
    const b = await seedProduct(tenantId, category.id, { basePrice: "30" });
    const preview = await previewBulkEdit(tenantId, [a.id, b.id], { field: "price", mode: "amount", value: -5 });
    const before = await getCatalogVersion(tenantId);
    const res = await applyBulkEdit(tenantId, [a.id, b.id], { field: "price", mode: "amount", value: -5 }, preview.catalogVersion, audit);
    expect(res.updated).toBe(2);
    expect((await getProduct(tenantId, a.id)).basePrice).toBe("15.00");
    expect((await getProduct(tenantId, b.id)).basePrice).toBe("25.00");
    const evs = await events(tenantId, "catalog.product.bulk_updated");
    expect(evs).toHaveLength(2);
    expect(evs.find((e) => e.entityId === a.id)?.metadata).toMatchObject({ field: "price", before: "20", after: "15.00" });
    // No second, per-field event alongside it.
    expect(await events(tenantId, "catalog.product.price_changed")).toHaveLength(0);
    expect(await getCatalogVersion(tenantId)).toBe(before + 1);
  });

  it("a price that would fall under 0.01 is an error in the preview and blocks the whole apply", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id, { basePrice: "3" });
    const b = await seedProduct(tenantId, category.id, { basePrice: "50" });
    const change = { field: "price", mode: "amount", value: -5 } as const;
    const preview = await previewBulkEdit(tenantId, [a.id, b.id], change);
    expect(preview.rows.find((r) => r.productId === a.id)?.error).toMatch(/0\.01/);
    expect(preview.errorCount).toBe(1);
    await expect(applyBulkEdit(tenantId, [a.id, b.id], change, preview.catalogVersion)).rejects.toBeInstanceOf(BulkEditError);
    expect((await getProduct(tenantId, b.id)).basePrice).toBe("50");
  });

  it("refuses to apply when the catalog changed since the preview", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id, { basePrice: "10" });
    const change = { field: "price", mode: "set", value: 12 } as const;
    const preview = await previewBulkEdit(tenantId, [a.id], change);
    await updateProduct(tenantId, a.id, { basePrice: "11" });
    await expect(applyBulkEdit(tenantId, [a.id], change, preview.catalogVersion)).rejects.toMatchObject({ reason: "stale" });
    expect((await getProduct(tenantId, a.id)).basePrice).toBe("11");
  });

  it("moves products to another of the tenant's categories, and refuses a foreign category", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const other = await seedCatalogTenant();
    const drinks = await createCategory(tenantId, { nameEn: "Drinks", nameAr: "مشروبات" });
    const a = await seedProduct(tenantId, category.id);
    const preview = await previewBulkEdit(tenantId, [a.id], { field: "category", categoryId: drinks.id });
    expect(preview.rows[0]).toMatchObject({ before: "Mains", after: "Drinks" });
    await applyBulkEdit(tenantId, [a.id], { field: "category", categoryId: drinks.id }, preview.catalogVersion);
    expect((await getProduct(tenantId, a.id)).categoryId).toBe(drinks.id);
    await expect(previewBulkEdit(tenantId, [a.id], { field: "category", categoryId: other.category.id })).rejects.toBeInstanceOf(BulkEditError);
  });

  it("publishes and unpublishes", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id);
    const v = (await previewBulkEdit(tenantId, [a.id], { field: "published", value: true })).catalogVersion;
    await applyBulkEdit(tenantId, [a.id], { field: "published", value: true }, v);
    expect((await getPublishedMenu(tenantId)).categories.flatMap((c) => c.products)).toHaveLength(1);
  });

  it("sets availability at one branch and keeps an existing price override", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const branch = await createBranch(tenantId, { name: "Main" });
    const a = await seedProduct(tenantId, category.id);
    const b = await seedProduct(tenantId, category.id);
    await setBranchAvailability(tenantId, branch.id, a.id, true, 99);
    const change = { field: "availability", branchId: branch.id, available: false } as const;
    const preview = await previewBulkEdit(tenantId, [a.id, b.id], change);
    expect(preview.rows.map((r) => [r.before, r.after])).toEqual([["available", "unavailable"], ["available", "unavailable"]]);
    await applyBulkEdit(tenantId, [a.id, b.id], change, preview.catalogVersion);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(branchProductAvailability));
    expect(rows.find((r) => r.productId === a.id)).toMatchObject({ isAvailable: false, priceOverride: "99" });
    expect(rows.find((r) => r.productId === b.id)).toMatchObject({ isAvailable: false });

    const back = { field: "availability", branchId: branch.id, available: true } as const;
    await applyBulkEdit(tenantId, [a.id, b.id], back, (await previewBulkEdit(tenantId, [a.id, b.id], back)).catalogVersion);
    const after = await withTenant(tenantId, (tx) => tx.select().from(branchProductAvailability));
    expect(after.find((r) => r.productId === a.id)).toMatchObject({ isAvailable: true, priceOverride: "99" });
    expect(after.find((r) => r.productId === b.id)).toBeUndefined();
  });

  it("archived, unknown and foreign products are row errors; the selection is capped", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const other = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id);
    const gone = await seedProduct(tenantId, category.id);
    await archiveProduct(tenantId, gone.id);
    const foreign = await seedProduct(other.tenantId, other.category.id);
    const preview = await previewBulkEdit(tenantId, [a.id, gone.id, foreign.id], { field: "published", value: false });
    expect(preview.rows.map((r) => r.error === null)).toEqual([true, false, false]);
    const tooMany = Array.from({ length: MAX_BULK_PRODUCTS + 1 }, () => a.id);
    await expect(previewBulkEdit(tenantId, tooMany, { field: "published", value: false })).rejects.toBeInstanceOf(BulkEditError);
    await expect(previewBulkEdit(tenantId, [], { field: "published", value: false })).rejects.toBeInstanceOf(BulkEditError);
  });

  it("flags a price change on products whose base price is not what shoppers pay: variants, branch price overrides (review #10)", async () => {
    const { tenantId, category } = await seedCatalogTenant({ vertical: "retail" });
    const branch = await createBranch(tenantId, { name: "Downtown" });
    const plain = await seedProduct(tenantId, category.id, { basePrice: "10" });
    const sized = await seedProduct(tenantId, category.id, { basePrice: "10" });
    await upsertVariant(tenantId, sized.id, { nameEn: "L", nameAr: "ك", price: "14" });
    const local = await seedProduct(tenantId, category.id, { basePrice: "10" });
    await setBranchAvailability(tenantId, branch.id, local.id, true, 12);
    const preview = await previewBulkEdit(tenantId, [plain.id, sized.id, local.id], { field: "price", mode: "percent", value: 10 });
    const byId = new Map(preview.rows.map((r) => [r.productId, r]));
    expect(byId.get(plain.id)!.warnings).toEqual([]);
    expect(byId.get(sized.id)!.warnings).toEqual([expect.stringMatching(/1 variant.*own price/)]);
    expect(byId.get(local.id)!.warnings).toEqual([expect.stringMatching(/1 branch.*Downtown/)]);
    expect(preview.warningCount).toBe(2);
    expect(preview.errorCount).toBe(0); // a warning, not a block
    // Only price changes carry these warnings.
    const pub = await previewBulkEdit(tenantId, [sized.id, local.id], { field: "published", value: true });
    expect(pub.rows.every((r) => r.warnings.length === 0)).toBe(true);
  });

  it("malformed ids are a refusal (a client error), never a database error (review #12)", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const a = await seedProduct(tenantId, category.id);
    const preview = await previewBulkEdit(tenantId, [a.id, "not-a-uuid"], { field: "published", value: true });
    expect(preview.rows.find((r) => r.productId === "not-a-uuid")?.error).toMatch(/not found/i);
    await expect(previewBulkEdit(tenantId, [a.id], { field: "category", categoryId: "x" })).rejects.toMatchObject({ reason: "bad_category" });
    await expect(previewBulkEdit(tenantId, [a.id], { field: "availability", branchId: "x", available: false })).rejects.toMatchObject({ reason: "bad_branch" });
    await expect(applyBulkEdit(tenantId, ["nope"], { field: "published", value: true }, preview.catalogVersion)).rejects.toBeInstanceOf(BulkEditError);
  });
});
