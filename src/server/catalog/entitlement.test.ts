import { describe, it, expect, vi, afterEach } from "vitest";
import { QuotaExceededError } from "@/server/entitlements/errors";
import * as service from "./service";
import { archiveProduct, restoreProduct } from "./archive";
import { previewCatalogImport, applyCatalogImport, IMPORT_COLUMNS } from "./import-export";
import { seedCatalogTenant, seedProduct } from "./test-fixtures";

/**
 * Review #5: creating a product, creating products by import and restoring an
 * archived product all add a live product, so all three go through ONE
 * entitlement check (`assertCanAddProducts`). A plan rule added there (the
 * order-cap consequence of #265) then covers every path at once.
 */
const csv = (...lines: string[]) => [IMPORT_COLUMNS.join(","), ...lines].join("\r\n");

afterEach(() => vi.restoreAllMocks());

describe("one entitlement check for adding live products", () => {
  it("import creation and restore call assertCanAddProducts with the number of products they add", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await archiveProduct(tenantId, p.id);
    const spy = vi.spyOn(service, "assertCanAddProducts");

    await restoreProduct(tenantId, p.id);
    expect(spy).toHaveBeenLastCalledWith(tenantId, 1);

    const file = csv("E1,A,أ,,,Mains,,1,,,,,,,,,", "E2,B,ب,,,Mains,,1,,,,,,,,,");
    const preview = await previewCatalogImport(tenantId, file);
    await applyCatalogImport(tenantId, file, preview.catalogVersion, audit);
    expect(spy).toHaveBeenLastCalledWith(tenantId, 2);
  });

  it("a refusal from the shared check stops each path before it writes", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant();
    const p = await seedProduct(tenantId, category.id);
    await archiveProduct(tenantId, p.id);
    vi.spyOn(service, "assertCanAddProducts").mockRejectedValue(new QuotaExceededError("products", 1, 1));

    await expect(restoreProduct(tenantId, p.id)).rejects.toBeInstanceOf(QuotaExceededError);
    const file = csv("E1,A,أ,,,Mains,,1,,,,,,,,,");
    const preview = await previewCatalogImport(tenantId, file);
    await expect(applyCatalogImport(tenantId, file, preview.catalogVersion, audit)).rejects.toBeInstanceOf(QuotaExceededError);
    expect(await service.listProducts(tenantId)).toHaveLength(0);
  });

  it("counts what the call adds: at the limit, adding one more is refused on every path", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant({ plan: "basic" }); // 50 products
    for (let i = 0; i < 49; i++) await seedProduct(tenantId, category.id, { sku: `F${i}` });
    const extra = await seedProduct(tenantId, category.id, { sku: "X" });
    await archiveProduct(tenantId, extra.id);
    await seedProduct(tenantId, category.id, { sku: "F49" }); // 50 live

    await expect(seedProduct(tenantId, category.id)).rejects.toBeInstanceOf(QuotaExceededError);
    await expect(restoreProduct(tenantId, extra.id)).rejects.toBeInstanceOf(QuotaExceededError);
    const file = csv("NEW,A,أ,,,Mains,,1,,,,,,,,,");
    const preview = await previewCatalogImport(tenantId, file);
    await expect(applyCatalogImport(tenantId, file, preview.catalogVersion, audit)).rejects.toBeInstanceOf(QuotaExceededError);
  });
});
