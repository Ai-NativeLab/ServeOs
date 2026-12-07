import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { products, productVariants } from "./schema";
import { listCategories, listProducts, updateProduct, getPublishedMenu } from "./service";
import { upsertVariant, setProductStock } from "./variants";
import { archiveProduct } from "./archive";
import { parseCsv, serializeCsv, BOM } from "./csv";
import {
  exportCatalogCsv, previewCatalogImport, applyCatalogImport, CatalogImportError,
  IMPORT_COLUMNS, MAX_IMPORT_ROWS, MAX_IMPORT_BYTES,
} from "./import-export";
import { seedCatalogTenant, seedProduct } from "./test-fixtures";

const HEADER = IMPORT_COLUMNS.join(",");
const csv = (...lines: string[]) => [HEADER, ...lines].join("\r\n") + "\r\n";
/** sku,name_en,name_ar,description_en,description_ar,category_en,category_ar,price,published,brand,track_stock,stock,variant_sku,variant_name_en,variant_name_ar,variant_price,variant_stock */

async function events(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

describe("catalog export", () => {
  it("exports Arabic and English, prices, category, SKU, variants and tracked stock, with a BOM, archived excluded", async () => {
    const { tenantId, category } = await seedCatalogTenant({ vertical: "retail" });
    const tea = await seedProduct(tenantId, category.id, { nameEn: "Tea", nameAr: "شاي", sku: "TEA-1", basePrice: "12.5", descriptionAr: "=cmd" });
    await updateProduct(tenantId, tea.id, { isPublished: true });
    await setProductStock(tenantId, tea.id, 7);
    const shirt = await seedProduct(tenantId, category.id, { nameEn: "Shirt", nameAr: "قميص", sku: "SH", basePrice: "100" });
    await upsertVariant(tenantId, shirt.id, { nameEn: "Small", nameAr: "صغير", sku: "SH-S", price: "100", stockQuantity: 3 });
    await upsertVariant(tenantId, shirt.id, { nameEn: "Large", nameAr: "كبير", sku: "SH-L", price: "120", stockQuantity: null });
    const old = await seedProduct(tenantId, category.id, { nameEn: "Old", sku: "OLD" });
    await archiveProduct(tenantId, old.id);

    const out = await exportCatalogCsv(tenantId);
    expect(out.startsWith(BOM)).toBe(true);
    const rows = parseCsv(out);
    expect(rows[0]).toEqual([...IMPORT_COLUMNS]);
    const body = rows.slice(1).map((r) => Object.fromEntries(IMPORT_COLUMNS.map((c, i) => [c, r[i]])));
    expect(body).toHaveLength(3);
    expect(body[0]).toMatchObject({
      sku: "TEA-1", name_en: "Tea", name_ar: "شاي", category_en: "Mains", category_ar: "رئيسي",
      price: "12.50", published: "true", track_stock: "true", stock: "7", variant_sku: "",
      description_ar: "'=cmd", // formula guard
    });
    expect(body.slice(1).map((r) => [r.sku, r.variant_sku, r.variant_name_ar, r.variant_price, r.variant_stock]))
      .toEqual([["SH", "SH-S", "صغير", "100.00", "3"], ["SH", "SH-L", "كبير", "120.00", ""]]);
    expect(body.some((r) => r.sku === "OLD")).toBe(false);
  });
});

describe("catalog import — preview", () => {
  it("lists each row's action and every error, and writes nothing", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    await seedProduct(tenantId, category.id, { sku: "EXIST", nameEn: "Exists" });
    const file = csv(
      "EXIST,Exists v2,موجود,,,Mains,,15,true,,,,,,,,",
      "NEW-1,New,جديد,,,Drinks,مشروبات,9.5,,,,,,,,,",
      ",No sku,بلا,,,Mains,,5,,,,,,,,,",
      "BAD-P,Bad price,سعر,,,Mains,,12.345,,,,,,,,,",
      "BAD-N,,,,,Mains,,abc,maybe,,,,,,,,",
    );
    const before = await listProducts(tenantId);
    const preview = await previewCatalogImport(tenantId, file);
    expect(preview.rows.map((r) => [r.line, r.action])).toEqual([[2, "update"], [3, "create"], [4, "error"], [5, "error"], [6, "error"]]);
    expect(preview.rows[2].errors).toEqual([expect.stringMatching(/SKU/)]);
    expect(preview.rows[3].errors).toEqual([expect.stringMatching(/price/i)]);
    expect(preview.rows[4].errors.length).toBeGreaterThanOrEqual(4); // name_en, name_ar, price, published
    expect(preview.errorCount).toBe(3);
    expect(preview.creates).toBe(1);
    expect(preview.updates).toBe(1);
    expect(await listProducts(tenantId)).toEqual(before);
  });

  it("refuses a file without the required columns, with unknown columns, over the row cap or the size cap", async () => {
    const { tenantId } = await seedCatalogTenant();
    await expect(previewCatalogImport(tenantId, "sku,name_en\r\nA,B\r\n")).rejects.toMatchObject({ reason: "missing_columns" });
    await expect(previewCatalogImport(tenantId, `${HEADER},colour\r\n`)).rejects.toMatchObject({ reason: "unknown_columns" });
    const many = csv(...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `S${i},N,ن,,,Mains,,1,,,,,,,,,`));
    await expect(previewCatalogImport(tenantId, many)).rejects.toMatchObject({ reason: "too_many_rows" });
    await expect(previewCatalogImport(tenantId, "x".repeat(MAX_IMPORT_BYTES + 1))).rejects.toBeInstanceOf(CatalogImportError);
  });

  it("a SKU matching an archived product, or a variant column on a restaurant, is a row error", async () => {
    const { tenantId, category } = await seedCatalogTenant({ vertical: "restaurant" });
    const old = await seedProduct(tenantId, category.id, { sku: "ARCH" });
    await archiveProduct(tenantId, old.id);
    const preview = await previewCatalogImport(tenantId, csv(
      "ARCH,A,أ,,,Mains,,1,,,,,,,,,",
      "PIZ,Pizza,بيتزا,,,Mains,,100,,,,,PIZ-L,Large,كبير,120,",
    ));
    expect(preview.rows[0].errors).toEqual([expect.stringMatching(/archived/i)]);
    expect(preview.rows[1].errors).toEqual([expect.stringMatching(/variant/i)]);
  });

  it("accepts Arabic-Indic digits and the formula guard an export adds", async () => {
    const { tenantId } = await seedCatalogTenant();
    const preview = await previewCatalogImport(tenantId, csv("AR-1,Tea,شاي,,'=x,Mains,,١٢٫٥٠,,,,,,,,,"));
    expect(preview.errorCount).toBe(0);
    expect(preview.rows[0].action).toBe("create");
  });
});

describe("catalog import — apply", () => {
  it("creates and updates by SKU, creates missing categories, sets variants and stock, all in one go", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant({ vertical: "retail" });
    const existing = await seedProduct(tenantId, category.id, { sku: "TEA", nameEn: "Tea", nameAr: "شاي", basePrice: "10", descriptionEn: "keep me" });
    const file = csv(
      "TEA,Green tea,شاي أخضر,,,Mains,,11,true,,true,4,,,,,",
      "SH,Shirt,قميص,Cotton,قطن,Clothes,ملابس,100,false,Acme,,,SH-S,Small,صغير,100,3",
      "SH,Shirt,قميص,Cotton,قطن,Clothes,ملابس,100,false,Acme,,,SH-L,Large,كبير,120,",
    );
    const preview = await previewCatalogImport(tenantId, file);
    expect(preview.errorCount).toBe(0);
    const res = await applyCatalogImport(tenantId, file, preview.catalogVersion, audit);
    expect(res).toEqual({ created: 1, updated: 1 });

    const all = await listProducts(tenantId);
    const tea = all.find((p) => p.id === existing.id)!;
    expect(tea).toMatchObject({ nameEn: "Green tea", basePrice: "11", isPublished: true, trackStock: true, stockQuantity: 4, descriptionEn: "keep me" });
    const shirt = all.find((p) => p.sku === "SH")!;
    expect(shirt).toMatchObject({ nameAr: "قميص", descriptionAr: "قطن", brand: "Acme", isPublished: false });
    expect((await listCategories(tenantId)).map((c) => [c.nameEn, c.nameAr])).toContainEqual(["Clothes", "ملابس"]);
    const vars = await withTenant(tenantId, (tx) => tx.select().from(productVariants).where(eq(productVariants.productId, shirt.id)));
    expect(vars.map((v) => [v.sku, v.price, v.stockQuantity]).sort()).toEqual([["SH-L", "120", null], ["SH-S", "100", 3]]);

    const created = await events(tenantId, "catalog.product.created");
    expect(created.find((e) => e.entityId === shirt.id)?.metadata).toMatchObject({ source: "import" });
    expect((await events(tenantId, "catalog.product.updated")).find((e) => e.entityId === tea.id)?.metadata).toMatchObject({ source: "import" });
    expect(await events(tenantId, "catalog.import.applied")).toHaveLength(1);

    // Re-importing the same file changes nothing and creates nothing new.
    const again = await previewCatalogImport(tenantId, file);
    expect(again.creates).toBe(0);
    await applyCatalogImport(tenantId, file, again.catalogVersion, audit);
    expect(await listProducts(tenantId)).toHaveLength(2);
  });

  it("is all-or-nothing: a file with any bad row writes nothing", async () => {
    const { tenantId } = await seedCatalogTenant();
    const file = csv("OK,Fine,جيد,,,Mains,,5,,,,,,,,,", "BAD,Bad,سيء,,,Mains,,-1,,,,,,,,,");
    const preview = await previewCatalogImport(tenantId, file);
    await expect(applyCatalogImport(tenantId, file, preview.catalogVersion)).rejects.toMatchObject({ reason: "row_errors" });
    expect(await listProducts(tenantId)).toHaveLength(0);
  });

  it("refuses when the catalog changed since the preview", async () => {
    const { tenantId, category } = await seedCatalogTenant();
    const file = csv("N1,New,جديد,,,Mains,,5,,,,,,,,,");
    const preview = await previewCatalogImport(tenantId, file);
    await seedProduct(tenantId, category.id);
    await expect(applyCatalogImport(tenantId, file, preview.catalogVersion)).rejects.toMatchObject({ reason: "stale" });
  });

  it("checks the plan quota for the number of new products", async () => {
    const { tenantId } = await seedCatalogTenant({ plan: "basic" }); // 50 products
    const file = csv(...Array.from({ length: 51 }, (_, i) => `Q${i},N${i},ن,,,Mains,,1,,,,,,,,,`));
    const preview = await previewCatalogImport(tenantId, file);
    await expect(applyCatalogImport(tenantId, file, preview.catalogVersion)).rejects.toThrow();
    expect(await listProducts(tenantId)).toHaveLength(0);
  });

  it("an exported file imports back as pure updates", async () => {
    const { tenantId, category, audit } = await seedCatalogTenant({ vertical: "retail" });
    const p = await seedProduct(tenantId, category.id, { sku: "RT", nameEn: "=Round", nameAr: "ذهاب", basePrice: "3" });
    await upsertVariant(tenantId, p.id, { nameEn: "One", nameAr: "واحد", sku: "RT-1", price: "3" });
    const out = await exportCatalogCsv(tenantId);
    const preview = await previewCatalogImport(tenantId, out);
    expect(preview.errorCount).toBe(0);
    expect(preview.updates).toBe(1);
    await applyCatalogImport(tenantId, out, preview.catalogVersion, audit);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(products).where(eq(products.id, p.id)));
    expect(row.nameEn).toBe("=Round");
    expect((await getPublishedMenu(tenantId)).categories).toBeDefined();
    expect(serializeCsv([["x"]])).toBeTruthy();
  });
});
