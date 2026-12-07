import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { DomainError, type Locale } from "@/shared/errors";
import { checkQuota } from "@/server/entitlements/service";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { bumpCatalogVersion } from "./version";
import { catalogVersions, categories, products, productVariants, type Product, type ProductVariant } from "./schema";
import { countLiveProducts } from "./archive";
import { applyProductStockOnTx, applyVariantStockOnTx } from "./variants";
import { normalizeDigits, parseCsv, serializeCsv, unguardFormula } from "./csv";

/**
 * G9: the catalog as a spreadsheet. Export writes every live product (one row
 * per variant where it has variants); import creates or updates products BY
 * SKU after a preview that lists every row's errors, and applies all rows or
 * none. See the spec for what is and is not importable — in short: modifiers,
 * images, units of measure, branch availability, the prescription and
 * featured flags and sale prices are left exactly as they are.
 *
 * Blank cells on an update leave the stored value alone (a description is
 * never wiped by an empty column). Prices are regular prices.
 */

export const IMPORT_COLUMNS = [
  "sku", "name_en", "name_ar", "description_en", "description_ar", "category_en", "category_ar",
  "price", "published", "brand", "track_stock", "stock",
  "variant_sku", "variant_name_en", "variant_name_ar", "variant_price", "variant_stock",
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];
const REQUIRED: Column[] = ["sku", "name_en", "name_ar", "price", "category_en"];

export const MAX_IMPORT_ROWS = 2000;
/** Below Next's 1 MB server-action body limit, which the upload travels through. */
export const MAX_IMPORT_BYTES = 900 * 1024;

export class CatalogImportError extends DomainError {
  readonly code = "catalog_import_invalid";
  constructor(
    readonly reason: "too_large" | "bad_csv" | "empty" | "missing_columns" | "unknown_columns" | "too_many_rows" | "row_errors" | "stale",
    readonly detail: string = "",
  ) {
    super(`Catalog import refused: ${reason}${detail ? ` (${detail})` : ""}`);
    this.name = "CatalogImportError";
  }
  messageFor(locale: Locale): string {
    const en: Record<CatalogImportError["reason"], string> = {
      too_large: `The file is larger than ${MAX_IMPORT_BYTES / 1024} KB`,
      bad_csv: "The file is not a readable CSV",
      empty: "The file has no rows",
      missing_columns: `Missing required columns: ${this.detail}`,
      unknown_columns: `Unknown columns: ${this.detail}`,
      too_many_rows: `At most ${MAX_IMPORT_ROWS} rows per file — split it into smaller files`,
      row_errors: "Some rows have errors — fix them and preview again. Nothing was imported.",
      stale: "The catalog changed since the preview — preview again before importing",
    };
    const ar: Record<CatalogImportError["reason"], string> = {
      too_large: `حجم الملف أكبر من ${MAX_IMPORT_BYTES / 1024} كيلوبايت`,
      bad_csv: "تعذّرت قراءة الملف كملف CSV",
      empty: "الملف لا يحتوي على صفوف",
      missing_columns: `أعمدة مطلوبة ناقصة: ${this.detail}`,
      unknown_columns: `أعمدة غير معروفة: ${this.detail}`,
      too_many_rows: `الحد الأقصى ${MAX_IMPORT_ROWS} صف لكل ملف — قسّمه إلى ملفات أصغر`,
      row_errors: "بعض الصفوف بها أخطاء — صحّحها ثم أعد المعاينة. لم يتم استيراد أي شيء.",
      stale: "تغيّر الكتالوج منذ المعاينة — أعد المعاينة قبل الاستيراد",
    };
    return (locale === "ar" ? ar : en)[this.reason];
  }
}

// ── export ────────────────────────────────────────────────────────────────────

const money2 = (n: string | number) => Number(n).toFixed(2);

export async function exportCatalogCsv(tenantId: string): Promise<string> {
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  return withTenant(tenantId, async (tx) => {
    const cats = await tx.select().from(categories).where(eq(categories.tenantId, tenantId)).orderBy(asc(categories.sortOrder));
    const catOrder = new Map(cats.map((c, i) => [c.id, i]));
    const catById = new Map(cats.map((c) => [c.id, c]));
    const prods = (await tx.select().from(products)
      .where(and(eq(products.tenantId, tenantId), isNull(products.archivedAt)))
      .orderBy(asc(products.sortOrder), asc(products.createdAt)))
      .sort((a, b) => (catOrder.get(a.categoryId) ?? 0) - (catOrder.get(b.categoryId) ?? 0));
    const vars = prods.length === 0 ? [] : await tx.select().from(productVariants)
      .where(inArray(productVariants.productId, prods.map((p) => p.id)))
      .orderBy(asc(productVariants.sortOrder));

    const rows: string[][] = [[...IMPORT_COLUMNS]];
    for (const p of prods) {
      const c = catById.get(p.categoryId);
      const productCells = [
        p.sku ?? "", p.nameEn, p.nameAr, p.descriptionEn ?? "", p.descriptionAr ?? "", c?.nameEn ?? "", c?.nameAr ?? "",
        money2(p.basePrice), p.isPublished ? "true" : "false", p.brand ?? "",
      ];
      const pv = vars.filter((v) => v.productId === p.id);
      if (pv.length === 0) {
        const stockCells = caps.variants
          ? [p.trackStock ? "true" : "false", p.trackStock && p.stockQuantity !== null ? String(p.stockQuantity) : ""]
          : ["", ""];
        rows.push([...productCells, ...stockCells, "", "", "", "", ""]);
      } else {
        for (const v of pv) {
          rows.push([...productCells, "", "", v.sku ?? "", v.nameEn, v.nameAr, money2(v.price), v.stockQuantity === null ? "" : String(v.stockQuantity)]);
        }
      }
    }
    return serializeCsv(rows);
  });
}

// ── import: parsing and validation ────────────────────────────────────────────

export type ImportRowResult = { line: number; sku: string; name: string; action: "create" | "update" | "error"; errors: string[] };
export type ImportPreview = { catalogVersion: number; rows: ImportRowResult[]; errorCount: number; creates: number; updates: number };

type VariantPlan = { sku: string; nameEn: string; nameAr: string; price: string; stock: number | null };
type ProductPlan = {
  sku: string;
  lines: number[];
  existing: Product | null;
  nameEn: string; nameAr: string;
  descriptionEn: string | null; descriptionAr: string | null;
  categoryEn: string; categoryAr: string | null;
  price: string;
  published: boolean | null;
  brand: string | null;
  /** undefined = leave stock alone; null = stop tracking; number = tracked at that quantity. */
  stock: number | null | undefined;
  variants: VariantPlan[];
};

type Parsed = { results: ImportRowResult[]; plans: ProductPlan[] };

const PRICE_RE = /^\d+(\.\d{1,2})?$/;
const INT_RE = /^\d+$/;
const TRUE = new Set(["true", "yes", "y", "1", "نعم"]);
const FALSE = new Set(["false", "no", "n", "0", "لا"]);

function parseBool(raw: string): boolean | null | "bad" {
  if (raw === "") return null;
  const v = raw.toLowerCase();
  if (TRUE.has(v)) return true;
  if (FALSE.has(v)) return false;
  return "bad";
}

function readTable(text: string): { header: Column[]; body: Record<Column, string>[] } {
  if (Buffer.byteLength(text, "utf8") > MAX_IMPORT_BYTES) throw new CatalogImportError("too_large");
  let grid: string[][];
  try {
    grid = parseCsv(text);
  } catch {
    throw new CatalogImportError("bad_csv");
  }
  if (grid.length === 0) throw new CatalogImportError("empty");
  const header = grid[0].map((h) => h.trim().toLowerCase());
  const unknown = header.filter((h) => h !== "" && !(IMPORT_COLUMNS as readonly string[]).includes(h));
  if (unknown.length > 0) throw new CatalogImportError("unknown_columns", unknown.join(", "));
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length > 0) throw new CatalogImportError("missing_columns", missing.join(", "));
  const body = grid.slice(1);
  if (body.length > MAX_IMPORT_ROWS) throw new CatalogImportError("too_many_rows");
  return {
    header: header as Column[],
    body: body.map((cells) => Object.fromEntries(IMPORT_COLUMNS.map((c) => {
      const i = header.indexOf(c);
      return [c, i >= 0 ? unguardFormula((cells[i] ?? "").trim()) : ""];
    })) as Record<Column, string>),
  };
}

const PRODUCT_COLUMNS: Column[] = ["name_en", "name_ar", "description_en", "description_ar", "category_en", "category_ar", "price", "published", "brand", "track_stock", "stock"];

async function parseImport(tx: Tx, tenantId: string, text: string, caps: { variants: boolean }): Promise<Parsed> {
  const { body } = readTable(text);

  const results: ImportRowResult[] = body.map((r, i) => ({ line: i + 2, sku: r.sku, name: r.name_en, action: "error", errors: [] }));
  const skus = [...new Set(body.map((r) => r.sku).filter(Boolean))];
  const live = skus.length === 0 ? [] : await tx.select().from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.sku, skus), isNull(products.archivedAt)));
  const archived = skus.length === 0 ? [] : await tx.select({ sku: products.sku }).from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.sku, skus), isNotNull(products.archivedAt)));
  const archivedSkus = new Set(archived.map((a) => a.sku));

  // Per-row validation.
  type RowOk = { row: Record<Column, string>; res: ImportRowResult; isVariant: boolean };
  const ok: RowOk[] = [];
  body.forEach((row, i) => {
    const res = results[i];
    const e = res.errors;
    if (!row.sku) e.push("SKU is required");
    else if (row.sku.length > 64) e.push("SKU is longer than 64 characters");
    if (!row.name_en) e.push("name_en is required");
    if (!row.name_ar) e.push("name_ar is required");
    for (const c of ["name_en", "name_ar", "category_en", "category_ar", "brand"] as const) {
      if (row[c].length > 200) e.push(`${c} is longer than 200 characters`);
    }
    for (const c of ["description_en", "description_ar"] as const) {
      if (row[c].length > 2000) e.push(`${c} is longer than 2000 characters`);
    }
    if (!row.category_en) e.push("category_en is required");
    const price = normalizeDigits(row.price);
    if (!PRICE_RE.test(price)) e.push("price must be a number like 12.50 (at most 2 decimals, not negative)");
    if (parseBool(row.published) === "bad") e.push("published must be true or false");

    const isVariant = [row.variant_sku, row.variant_name_en, row.variant_name_ar, row.variant_price, row.variant_stock].some(Boolean);
    const hasStock = row.track_stock !== "" || row.stock !== "";
    if (hasStock && !caps.variants) e.push("track_stock/stock are not used for this store type — leave them empty (stock is kept in Inventory)");
    if (hasStock && isVariant) e.push("On a variant row, put stock in variant_stock and leave track_stock/stock empty");
    if (hasStock && caps.variants) {
      const track = parseBool(row.track_stock);
      if (track === "bad") e.push("track_stock must be true or false");
      const stock = normalizeDigits(row.stock);
      if (stock !== "" && !INT_RE.test(stock)) e.push("stock must be a whole number, 0 or more");
      if (track === true && stock === "") e.push("stock is required when track_stock is true");
      if (track === false && stock !== "") e.push("leave stock empty when track_stock is false");
    }
    if (isVariant) {
      if (!caps.variants) e.push("This store type has no variants — leave the variant columns empty");
      else {
        if (!row.variant_sku) e.push("variant_sku is required on a variant row");
        if (!row.variant_name_en) e.push("variant_name_en is required on a variant row");
        if (!row.variant_name_ar) e.push("variant_name_ar is required on a variant row");
        if (!PRICE_RE.test(normalizeDigits(row.variant_price))) e.push("variant_price must be a number like 12.50");
        const vs = normalizeDigits(row.variant_stock);
        if (vs !== "" && !INT_RE.test(vs)) e.push("variant_stock must be a whole number, 0 or more");
      }
    }
    if (row.sku && archivedSkus.has(row.sku) && !live.some((p) => p.sku === row.sku)) {
      e.push("This SKU belongs to an archived product — restore it first");
    }
    const matches = live.filter((p) => p.sku === row.sku).length;
    if (matches > 1) e.push(`This SKU matches ${matches} products — make SKUs unique first`);
    ok.push({ row, res, isVariant });
  });

  // Group rows by SKU into products.
  const groups = new Map<string, RowOk[]>();
  for (const r of ok) {
    if (!r.row.sku) continue;
    const g = groups.get(r.row.sku) ?? [];
    g.push(r);
    groups.set(r.row.sku, g);
  }

  const plans: ProductPlan[] = [];
  for (const [sku, rows] of groups) {
    const first = rows[0];
    const variantRows = rows.filter((r) => r.isVariant);
    if (variantRows.length > 0 && variantRows.length !== rows.length) {
      for (const r of rows) r.res.errors.push("Rows for one SKU must all be variant rows or a single product row");
    } else if (variantRows.length === 0 && rows.length > 1) {
      for (const r of rows.slice(1)) r.res.errors.push(`SKU appears more than once (first on line ${first.res.line})`);
    }
    for (const r of rows.slice(1)) {
      const diff = PRODUCT_COLUMNS.filter((c) => r.row[c] !== first.row[c]);
      if (diff.length > 0) r.res.errors.push(`Product columns (${diff.join(", ")}) differ from line ${first.res.line} for the same SKU`);
    }
    const seen = new Set<string>();
    for (const r of variantRows) {
      if (!r.row.variant_sku) continue;
      if (seen.has(r.row.variant_sku)) r.res.errors.push(`variant_sku ${r.row.variant_sku} appears twice for this product`);
      seen.add(r.row.variant_sku);
    }

    const existing = live.filter((p) => p.sku === sku).length === 1 ? live.find((p) => p.sku === sku)! : null;
    const groupOk = rows.every((r) => r.res.errors.length === 0);
    for (const r of rows) r.res.action = r.res.errors.length > 0 ? "error" : existing ? "update" : "create";
    if (!groupOk) {
      // One bad row spoils its whole product: never half-apply a product.
      for (const r of rows) if (r.res.errors.length === 0) r.res.errors.push("Another row for this SKU has an error");
      for (const r of rows) r.res.action = "error";
      continue;
    }

    const row = first.row;
    const track = parseBool(row.track_stock);
    const stockRaw = normalizeDigits(row.stock);
    plans.push({
      sku,
      lines: rows.map((r) => r.res.line),
      existing,
      nameEn: row.name_en,
      nameAr: row.name_ar,
      descriptionEn: row.description_en || null,
      descriptionAr: row.description_ar || null,
      categoryEn: row.category_en,
      categoryAr: row.category_ar || null,
      price: normalizeDigits(row.price),
      published: parseBool(row.published) as boolean | null,
      brand: row.brand || null,
      stock: row.track_stock === "" && row.stock === "" ? undefined : track === false ? null : Number(stockRaw),
      variants: variantRows.map((r) => ({
        sku: r.row.variant_sku,
        nameEn: r.row.variant_name_en,
        nameAr: r.row.variant_name_ar,
        price: normalizeDigits(r.row.variant_price),
        stock: r.row.variant_stock === "" ? null : Number(normalizeDigits(r.row.variant_stock)),
      })),
    });
  }
  // Rows that never reached a group (no SKU) are already errors.
  for (const r of ok) if (r.res.errors.length > 0) r.res.action = "error";
  return { results, plans };
}

async function versionOnTx(tx: Tx, tenantId: string): Promise<number> {
  const [row] = await tx.select({ version: catalogVersions.version }).from(catalogVersions)
    .where(eq(catalogVersions.tenantId, tenantId)).limit(1);
  return row?.version ?? 0;
}

async function capsFor(tenantId: string) {
  const tenant = await getTenantById(tenantId);
  return getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
}

/** Validates the file against the live catalog and reports every row. Writes nothing. */
export async function previewCatalogImport(tenantId: string, text: string): Promise<ImportPreview> {
  const caps = await capsFor(tenantId);
  return withTenant(tenantId, async (tx) => {
    const { results, plans } = await parseImport(tx, tenantId, text, caps);
    return {
      catalogVersion: await versionOnTx(tx, tenantId),
      rows: results,
      errorCount: results.filter((r) => r.action === "error").length,
      creates: plans.filter((p) => !p.existing).length,
      updates: plans.filter((p) => p.existing).length,
    };
  });
}

// ── import: apply ─────────────────────────────────────────────────────────────

/**
 * Re-parses and re-validates the same file and writes every row or none, in
 * one transaction. Refuses if any row errors, if the catalog moved since the
 * preview, or if the new products would exceed the plan's product quota.
 */
export async function applyCatalogImport(
  tenantId: string, text: string, previewedVersion: number, audit?: AuditActorInput,
): Promise<{ created: number; updated: number }> {
  const caps = await capsFor(tenantId);
  const ctx = { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
  const meta = (extra: Record<string, unknown> = {}) => ({ roleKey: audit?.roleKey ?? null, source: "import", ...extra });

  // The quota check reads the plan outside the write transaction, so count
  // first, check, then re-verify the version inside the transaction.
  const pre = await withTenant(tenantId, async (tx) => {
    const { results, plans } = await parseImport(tx, tenantId, text, caps);
    return { errors: results.some((r) => r.action === "error"), creates: plans.filter((p) => !p.existing).length, live: await countLiveProducts(tx, tenantId) };
  });
  if (pre.errors) throw new CatalogImportError("row_errors");
  if (pre.creates > 0) await checkQuota(tenantId, "products", pre.live + pre.creates - 1);

  return withTenant(tenantId, async (tx) => {
    await tx.select({ v: catalogVersions.version }).from(catalogVersions).where(eq(catalogVersions.tenantId, tenantId)).for("update");
    if ((await versionOnTx(tx, tenantId)) !== previewedVersion) throw new CatalogImportError("stale");
    const { results, plans } = await parseImport(tx, tenantId, text, caps);
    if (results.some((r) => r.action === "error")) throw new CatalogImportError("row_errors");

    // Categories by English name, case-insensitive; missing ones are created.
    const cats = await tx.select().from(categories).where(eq(categories.tenantId, tenantId));
    const catId = new Map(cats.map((c) => [c.nameEn.trim().toLowerCase(), c.id]));
    for (const p of plans) {
      const key = p.categoryEn.trim().toLowerCase();
      if (catId.has(key)) continue;
      const [c] = await tx.insert(categories).values({ tenantId, nameEn: p.categoryEn, nameAr: p.categoryAr ?? p.categoryEn, sortOrder: cats.length + catId.size }).returning();
      catId.set(key, c.id);
      await recordAuditEvent(ctx, {
        action: "catalog.category.created", entityType: "category", entityId: c.id,
        summary: `Category "${c.nameEn}" created`, metadata: meta(), actorType: audit?.actorType,
      }, tx);
    }

    let created = 0;
    let updated = 0;
    for (const p of plans) {
      const categoryId = catId.get(p.categoryEn.trim().toLowerCase())!;
      let product: Product;
      if (!p.existing) {
        [product] = await tx.insert(products).values({
          tenantId, categoryId, sku: p.sku, nameEn: p.nameEn, nameAr: p.nameAr,
          descriptionEn: p.descriptionEn, descriptionAr: p.descriptionAr,
          basePrice: p.price, isPublished: p.published ?? false, brand: p.brand,
        }).returning();
        created++;
        await recordAuditEvent(ctx, {
          action: "catalog.product.created", entityType: "product", entityId: product.id,
          summary: `Product "${product.nameEn}" created by import`, metadata: meta({ basePrice: product.basePrice, sku: p.sku }), actorType: audit?.actorType,
        }, tx);
      } else {
        const before = p.existing;
        [product] = await tx.update(products).set({
          categoryId, nameEn: p.nameEn, nameAr: p.nameAr, basePrice: p.price,
          ...(p.descriptionEn !== null ? { descriptionEn: p.descriptionEn } : {}),
          ...(p.descriptionAr !== null ? { descriptionAr: p.descriptionAr } : {}),
          ...(p.published !== null ? { isPublished: p.published } : {}),
          ...(p.brand !== null ? { brand: p.brand } : {}),
        }).where(eq(products.id, before.id)).returning();
        updated++;
        await recordAuditEvent(ctx, {
          action: "catalog.product.updated", entityType: "product", entityId: product.id,
          summary: `Product "${product.nameEn}" updated by import`, metadata: meta({ sku: p.sku }), actorType: audit?.actorType,
        }, tx);
        if (Number(before.basePrice) !== Number(product.basePrice)) {
          await recordAuditEvent(ctx, {
            action: "catalog.product.price_changed", entityType: "product", entityId: product.id,
            summary: `Price ${before.basePrice} → ${product.basePrice}`,
            metadata: meta({ before: before.basePrice, after: product.basePrice }), actorType: audit?.actorType,
          }, tx);
        }
      }

      if (p.stock !== undefined) {
        const changed = p.stock === null ? product.trackStock : !product.trackStock || product.stockQuantity !== p.stock;
        if (changed) await applyProductStockOnTx(tx, tenantId, product.id, p.stock, audit);
      }

      if (p.variants.length > 0) {
        const current: ProductVariant[] = await tx.select().from(productVariants).where(eq(productVariants.productId, product.id));
        let order = current.length;
        for (const v of p.variants) {
          const match = current.find((c) => c.sku === v.sku);
          let row: ProductVariant;
          if (match) {
            [row] = await tx.update(productVariants).set({ nameEn: v.nameEn, nameAr: v.nameAr, price: v.price })
              .where(eq(productVariants.id, match.id)).returning();
          } else {
            [row] = await tx.insert(productVariants).values({
              tenantId, productId: product.id, sku: v.sku, nameEn: v.nameEn, nameAr: v.nameAr, price: v.price, stockQuantity: null, sortOrder: order++,
            }).returning();
          }
          await recordAuditEvent(ctx, {
            action: "catalog.variant.upserted", entityType: "product_variant", entityId: row.id,
            summary: `Variant "${row.nameEn}" saved by import`, metadata: meta({ productId: product.id, price: row.price }), actorType: audit?.actorType,
          }, tx);
          if (row.stockQuantity !== v.stock) await applyVariantStockOnTx(tx, tenantId, row.id, v.stock, audit);
        }
      }
    }

    await recordAuditEvent(ctx, {
      action: "catalog.import.applied", entityType: "catalog", entityId: tenantId,
      summary: `Spreadsheet import: ${created} created, ${updated} updated`,
      metadata: meta({ created, updated, rows: results.length }), actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
    return { created, updated };
  });
}
