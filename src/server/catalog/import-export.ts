import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, max, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { DomainError, type Locale } from "@/shared/errors";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { recordAuditEvents, type AuditActorInput, type AuditEventInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { bumpCatalogVersion } from "./version";
import { catalogVersions, categories, products, productVariants, type Product, type ProductVariant } from "./schema";
import { assertCanAddProducts } from "./service";
import { applyProductStockOnTx, applyVariantStockOnTx, type StockSource } from "./variants";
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
 *
 * STOCK is opt-in. Sales move stock without moving the catalog version, so a
 * file exported on Monday still carries Monday's figures on Tuesday; importing
 * them would quietly put sold stock back. The stock columns are therefore
 * ignored unless the merchant ticks "update stock" — and then the preview shows
 * current → new per row, the apply re-reads every one of those current figures
 * under lock and refuses the whole file if any moved, and each change is
 * posted to the inventory ledger as an adjustment referencing the import.
 * A blank stock cell never changes anything; tracking stops only on an
 * explicit `track_stock=false` (product) or `variant_stock=untracked`.
 */

export const IMPORT_COLUMNS = [
  "sku", "name_en", "name_ar", "description_en", "description_ar", "category_en", "category_ar",
  "price", "published", "brand", "track_stock", "stock",
  "variant_sku", "variant_name_en", "variant_name_ar", "variant_price", "variant_stock",
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];
const REQUIRED: Column[] = ["sku", "name_en", "name_ar", "price", "category_en"];

export const MAX_IMPORT_ROWS = 2000;
/**
 * Stock CHANGES per file (rows whose figure differs from the current one).
 * Each is a ledger adjustment of ~20 statements on the write transaction,
 * which holds the store's sale lock: 2,000 of them measured 46,000 round
 * trips (4.3 s on a local database, far longer against a remote one), so
 * stock is capped well below the row cap. Prices and names are batched and
 * are not limited by this.
 */
export const MAX_IMPORT_STOCK_CHANGES = 250;
/** Below Next's 1 MB server-action body limit, which the upload travels through. */
export const MAX_IMPORT_BYTES = 900 * 1024;

export class CatalogImportError extends DomainError {
  readonly code = "catalog_import_invalid";
  constructor(
    readonly reason: "too_large" | "bad_csv" | "empty" | "missing_columns" | "unknown_columns" | "too_many_rows" | "too_many_stock_changes" | "row_errors" | "stale" | "stock_changed",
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
      too_many_stock_changes: `At most ${MAX_IMPORT_STOCK_CHANGES} stock changes per file (this one has ${this.detail}) — split the stock updates into smaller files, or untick "update stock" to import everything else`,
      row_errors: "Some rows have errors — fix them and preview again. Nothing was imported.",
      stale: "The catalog changed since the preview — preview again before importing",
      stock_changed: `Stock changed since the preview for ${this.detail} (a sale or a stock edit). Preview again to see the current stock. Nothing was imported.`,
    };
    const ar: Record<CatalogImportError["reason"], string> = {
      too_large: `حجم الملف أكبر من ${MAX_IMPORT_BYTES / 1024} كيلوبايت`,
      bad_csv: "تعذّرت قراءة الملف كملف CSV",
      empty: "الملف لا يحتوي على صفوف",
      missing_columns: `أعمدة مطلوبة ناقصة: ${this.detail}`,
      unknown_columns: `أعمدة غير معروفة: ${this.detail}`,
      too_many_rows: `الحد الأقصى ${MAX_IMPORT_ROWS} صف لكل ملف — قسّمه إلى ملفات أصغر`,
      too_many_stock_changes: `الحد الأقصى ${MAX_IMPORT_STOCK_CHANGES} تغيير مخزون لكل ملف (هذا الملف به ${this.detail}) — قسّم تحديثات المخزون إلى ملفات أصغر، أو ألغِ "تحديث المخزون" لاستيراد الباقي`,
      row_errors: "بعض الصفوف بها أخطاء — صحّحها ثم أعد المعاينة. لم يتم استيراد أي شيء.",
      stale: "تغيّر الكتالوج منذ المعاينة — أعد المعاينة قبل الاستيراد",
      stock_changed: `تغيّر المخزون منذ المعاينة لـ ${this.detail} (بيع أو تعديل مخزون). أعد المعاينة لترى المخزون الحالي. لم يتم استيراد أي شيء.`,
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

/** null = untracked. `isNew` = the product or variant does not exist yet. */
export type StockChange = { current: number | null; next: number | null; isNew: boolean };
export type ImportRowResult = {
  line: number; sku: string; name: string; action: "create" | "update" | "error"; errors: string[];
  /** Only with "update stock" on, and only on a row whose stock cells say something. */
  stock?: StockChange;
};
export type ImportPreview = {
  catalogVersion: number;
  updateStock: boolean;
  /** "Update stock" is off but the file has stock figures — they will be ignored. */
  stockColumnsIgnored: boolean;
  rows: ImportRowResult[];
  errorCount: number;
  creates: number;
  updates: number;
  /**
   * The current stock the preview showed, per stock-bearing row of an existing
   * product or variant (key: `stockKey(sku, variantSku)`). The apply is given
   * these back and refuses if any no longer matches the live figure.
   */
  expectedStock: Record<string, number | null>;
};
export type ImportOptions = { updateStock?: boolean };
export type ApplyImportOptions = ImportOptions & { expectedStock?: Record<string, number | null> };

/** One stock-bearing row's identity: the product SKU, plus the variant SKU on a variant row. */
export const stockKey = (sku: string, variantSku: string | null) => JSON.stringify([sku, variantSku]);

/** undefined = leave stock alone; null = stop tracking; number = tracked at that quantity. */
type StockTarget = number | null | undefined;
type VariantPlan = { line: number; sku: string; nameEn: string; nameAr: string; price: string; stock: StockTarget };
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
  stock: StockTarget;
  variants: VariantPlan[];
};

type Parsed = { results: ImportRowResult[]; plans: ProductPlan[]; stockColumnsIgnored: boolean; existingVariants: ProductVariant[] };

const PRICE_RE = /^\d+(\.\d{1,2})?$/;
const INT_RE = /^\d+$/;
const TRUE = new Set(["true", "yes", "y", "1", "نعم"]);
const FALSE = new Set(["false", "no", "n", "0", "لا"]);
/** The explicit value that stops tracking a variant's stock (a blank cell changes nothing). */
export const VARIANT_UNTRACKED = "untracked";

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

/** What a product row's stock cells ask for (cells already validated). */
function productStockTarget(row: Record<Column, string>): StockTarget {
  if (row.track_stock === "" && row.stock === "") return undefined;
  if (parseBool(row.track_stock) === false) return null;
  return Number(normalizeDigits(row.stock));
}

/** What a variant row's stock cell asks for (cell already validated). */
function variantStockTarget(raw: string): StockTarget {
  if (raw === "") return undefined;
  if (raw.toLowerCase() === VARIANT_UNTRACKED) return null;
  return Number(normalizeDigits(raw));
}

/** The figure the merchant sees as "current": null = untracked. */
const productCurrent = (p: Pick<Product, "trackStock" | "stockQuantity">) => (p.trackStock ? (p.stockQuantity ?? 0) : null);

async function parseImport(tx: Tx, tenantId: string, text: string, caps: { variants: boolean }, opts: ImportOptions): Promise<Parsed> {
  const { body } = readTable(text);
  const updateStock = Boolean(opts.updateStock);

  const results: ImportRowResult[] = body.map((r, i) => ({ line: i + 2, sku: r.sku, name: r.name_en, action: "error", errors: [] }));
  const skus = [...new Set(body.map((r) => r.sku).filter(Boolean))];
  const live = skus.length === 0 ? [] : await tx.select().from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.sku, skus), isNull(products.archivedAt)));
  const archived = skus.length === 0 ? [] : await tx.select({ sku: products.sku }).from(products)
    .where(and(eq(products.tenantId, tenantId), inArray(products.sku, skus), isNotNull(products.archivedAt)));
  const archivedSkus = new Set(archived.map((a) => a.sku));
  const liveBySku = new Map<string, Product[]>();
  for (const p of live) liveBySku.set(p.sku!, [...(liveBySku.get(p.sku!) ?? []), p]);

  let stockColumnsIgnored = false;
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

    // With "update stock" off a lone variant_stock figure is ignored like every other stock cell.
    const isVariant = [row.variant_sku, row.variant_name_en, row.variant_name_ar, row.variant_price].some(Boolean)
      || (updateStock && row.variant_stock !== "");
    const hasStock = row.track_stock !== "" || row.stock !== "";
    if (!updateStock) {
      // Stock columns are ignored entirely: an old export's figures must not
      // even be able to fail the file.
      if (hasStock || row.variant_stock !== "") stockColumnsIgnored = true;
    } else {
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
    }
    if (isVariant) {
      if (!caps.variants) e.push("This store type has no variants — leave the variant columns empty");
      else {
        if (!row.variant_sku) e.push("variant_sku is required on a variant row");
        if (!row.variant_name_en) e.push("variant_name_en is required on a variant row");
        if (!row.variant_name_ar) e.push("variant_name_ar is required on a variant row");
        if (!PRICE_RE.test(normalizeDigits(row.variant_price))) e.push("variant_price must be a number like 12.50");
        const vs = normalizeDigits(row.variant_stock);
        if (updateStock && vs !== "" && !INT_RE.test(vs) && vs.toLowerCase() !== VARIANT_UNTRACKED) {
          e.push(`variant_stock must be a whole number, 0 or more, or "${VARIANT_UNTRACKED}"`);
        }
      }
    }
    if (row.sku && archivedSkus.has(row.sku) && !liveBySku.has(row.sku)) {
      e.push("This SKU belongs to an archived product — restore it first");
    }
    const matches = liveBySku.get(row.sku)?.length ?? 0;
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
    const compared = updateStock ? PRODUCT_COLUMNS : PRODUCT_COLUMNS.filter((c) => c !== "track_stock" && c !== "stock");
    for (const r of rows.slice(1)) {
      const diff = compared.filter((c) => r.row[c] !== first.row[c]);
      if (diff.length > 0) r.res.errors.push(`Product columns (${diff.join(", ")}) differ from line ${first.res.line} for the same SKU`);
    }
    const seen = new Set<string>();
    for (const r of variantRows) {
      if (!r.row.variant_sku) continue;
      if (seen.has(r.row.variant_sku)) r.res.errors.push(`variant_sku ${r.row.variant_sku} appears twice for this product`);
      seen.add(r.row.variant_sku);
    }

    const candidates = liveBySku.get(sku) ?? [];
    const existing = candidates.length === 1 ? candidates[0] : null;
    const groupOk = rows.every((r) => r.res.errors.length === 0);
    for (const r of rows) r.res.action = r.res.errors.length > 0 ? "error" : existing ? "update" : "create";
    if (!groupOk) {
      // One bad row spoils its whole product: never half-apply a product.
      for (const r of rows) if (r.res.errors.length === 0) r.res.errors.push("Another row for this SKU has an error");
      for (const r of rows) r.res.action = "error";
      continue;
    }

    const row = first.row;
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
      stock: updateStock && variantRows.length === 0 ? productStockTarget(row) : undefined,
      variants: variantRows.map((r) => ({
        line: r.res.line,
        sku: r.row.variant_sku,
        nameEn: r.row.variant_name_en,
        nameAr: r.row.variant_name_ar,
        price: normalizeDigits(r.row.variant_price),
        stock: updateStock ? variantStockTarget(r.row.variant_stock) : undefined,
      })),
    });
  }
  // Rows that never reached a group (no SKU) are already errors.
  for (const r of ok) if (r.res.errors.length > 0) r.res.action = "error";

  const withVariants = plans.filter((p) => p.existing && p.variants.length > 0).map((p) => p.existing!.id);
  const existingVariants = withVariants.length === 0 ? [] : await tx.select().from(productVariants)
    .where(inArray(productVariants.productId, withVariants));

  // Current → new stock per stock-bearing row, for the preview.
  if (updateStock) {
    const byLine = new Map(results.map((r) => [r.line, r]));
    for (const p of plans) {
      if (p.stock !== undefined) {
        byLine.get(p.lines[0])!.stock = { current: p.existing ? productCurrent(p.existing) : null, next: p.stock, isNew: !p.existing };
      }
      for (const v of p.variants) {
        if (v.stock === undefined) continue;
        const cur = p.existing ? existingVariants.find((x) => x.productId === p.existing!.id && x.sku === v.sku) : undefined;
        byLine.get(v.line)!.stock = { current: cur ? cur.stockQuantity : null, next: v.stock, isNew: !cur };
      }
    }
  }
  if (updateStock) {
    const changes = results.filter((r) => r.stock && (r.stock.isNew ? r.stock.next !== null : r.stock.current !== r.stock.next)).length;
    if (changes > MAX_IMPORT_STOCK_CHANGES) throw new CatalogImportError("too_many_stock_changes", String(changes));
  }
  return { results, plans, stockColumnsIgnored, existingVariants };
}

/** The preview's "current" figures, keyed by stockKey — what the apply re-checks. */
function expectedStockOf(plans: ProductPlan[], existingVariants: ProductVariant[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const p of plans) {
    if (!p.existing) continue;
    if (p.stock !== undefined) out[stockKey(p.sku, null)] = productCurrent(p.existing);
    for (const v of p.variants) {
      if (v.stock === undefined) continue;
      const cur = existingVariants.find((x) => x.productId === p.existing!.id && x.sku === v.sku);
      if (cur) out[stockKey(p.sku, v.sku)] = cur.stockQuantity;
    }
  }
  return out;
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
export async function previewCatalogImport(tenantId: string, text: string, opts: ImportOptions = {}): Promise<ImportPreview> {
  const caps = await capsFor(tenantId);
  return withTenant(tenantId, async (tx) => {
    const { results, plans, stockColumnsIgnored, existingVariants } = await parseImport(tx, tenantId, text, caps, opts);
    return {
      catalogVersion: await versionOnTx(tx, tenantId),
      updateStock: Boolean(opts.updateStock),
      stockColumnsIgnored,
      rows: results,
      errorCount: results.filter((r) => r.action === "error").length,
      creates: plans.filter((p) => !p.existing).length,
      updates: plans.filter((p) => p.existing).length,
      expectedStock: expectedStockOf(plans, existingVariants),
    };
  });
}

// ── import: apply ─────────────────────────────────────────────────────────────

/** Rows per multi-row INSERT / UPDATE … FROM (VALUES …) statement. */
const WRITE_CHUNK = 500;
/** Bounds on the apply's write transaction, so it can never hold the store's locks open-endedly. */
const APPLY_LOCK_TIMEOUT = "5s";
const APPLY_STATEMENT_TIMEOUT = "30s";

function chunks<T>(arr: T[], n = WRITE_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

type Changes = Record<string, { before: unknown; after: unknown }>;
function diff(before: Record<string, unknown>, after: Record<string, unknown>): Changes {
  const out: Changes = {};
  for (const [k, v] of Object.entries(after)) if (before[k] !== v) out[k] = { before: before[k] ?? null, after: v };
  return out;
}
const samePrice = (a: string, b: string) => Number(a) === Number(b);

/**
 * Writes every row or none. The work is split so the part that holds locks is
 * short:
 *
 *  1. Parse and validate the whole file, and run the plan entitlement check,
 *     with NO lock held.
 *  2. One write transaction, bounded by lock_timeout and statement_timeout,
 *     taking its locks in one fixed order: the store's advisory lock (the one
 *     placeOrder and the audit chain take, so the import queues behind a sale
 *     in flight instead of deadlocking with it) → catalog_versions (refuse if
 *     the catalog moved since the preview) → the products the file touches, by
 *     id → their variants, by id. With "update stock" on it re-checks every
 *     previewed stock figure against the locked rows and refuses on any move.
 *  3. Writes in batches: one multi-row statement per 500 creates / updates /
 *     audit events instead of one round trip per field; only stock changes go
 *     row by row, because each one is a ledger adjustment.
 *
 * The file stays capped at MAX_IMPORT_ROWS, so this transaction is one bounded
 * unit (measured in import-scale.test.ts); splitting it into resumable chunks
 * would trade the merchant's all-or-nothing guarantee for nothing at this size.
 */
export async function applyCatalogImport(
  tenantId: string, text: string, previewedVersion: number, audit?: AuditActorInput, opts: ApplyImportOptions = {},
): Promise<{ created: number; updated: number }> {
  const caps = await capsFor(tenantId);
  const updateStock = Boolean(opts.updateStock);
  const ctx = { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
  const importId = randomUUID();
  const meta = (extra: Record<string, unknown> = {}) => ({ roleKey: audit?.roleKey ?? null, source: "import", importId, ...extra });
  const event = (e: Omit<AuditEventInput, "actorType">): AuditEventInput => ({ ...e, actorType: audit?.actorType });

  // 1. Validate fully before taking any lock.
  const { results, plans } = await withTenant(tenantId, (tx) => parseImport(tx, tenantId, text, caps, { updateStock }));
  if (results.some((r) => r.action === "error")) throw new CatalogImportError("row_errors");
  const createCount = plans.filter((p) => !p.existing).length;
  // The same single check createProduct and restoreProduct use.
  if (createCount > 0) await assertCanAddProducts(tenantId, createCount);

  return withTenant(tenantId, async (tx) => {
    // 2. Bounded, ordered locks.
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${APPLY_LOCK_TIMEOUT}'`));
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${APPLY_STATEMENT_TIMEOUT}'`));
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId})::bigint)`);
    await tx.select({ v: catalogVersions.version }).from(catalogVersions).where(eq(catalogVersions.tenantId, tenantId)).for("update");
    // Unchanged version = no catalog row moved since the preview, so the plan
    // validated above still describes the live catalog. Stock is the one thing
    // that moves without a version bump (sales, refunds, inventory) — re-read below.
    if ((await versionOnTx(tx, tenantId)) !== previewedVersion) throw new CatalogImportError("stale");

    const touchedIds = plans.filter((p) => p.existing).map((p) => p.existing!.id).sort();
    const lockedProducts = new Map<string, Product>();
    for (const ids of chunks(touchedIds)) {
      const rows = await tx.select().from(products).where(inArray(products.id, ids)).orderBy(asc(products.id)).for("update");
      for (const r of rows) lockedProducts.set(r.id, r);
    }
    const variantOwners = plans.filter((p) => p.existing && p.variants.length > 0).map((p) => p.existing!.id).sort();
    const lockedVariants: ProductVariant[] = [];
    for (const ids of chunks(variantOwners)) {
      lockedVariants.push(...await tx.select().from(productVariants).where(inArray(productVariants.productId, ids)).orderBy(asc(productVariants.id)).for("update"));
    }

    if (updateStock) {
      const live = expectedStockOf(plans.map((p) => (p.existing ? { ...p, existing: lockedProducts.get(p.existing.id)! } : p)), lockedVariants);
      const expected = opts.expectedStock ?? {};
      const moved = Object.keys(live).filter((k) => !(k in expected) || expected[k] !== live[k]);
      if (moved.length > 0) {
        const labels = moved.map((k) => (JSON.parse(k) as [string, string | null]).filter(Boolean).join(" / "));
        throw new CatalogImportError("stock_changed", labels.length > 10 ? `${labels.slice(0, 10).join(", ")} and ${labels.length - 10} more` : labels.join(", "));
      }
    }

    // 3. Batched writes. Audit events are collected and appended in one go.
    const events: AuditEventInput[] = [];

    // Categories by English name, case-insensitive; missing ones are created
    // after the existing ones, in the order the file first names them.
    const cats = await tx.select({ id: categories.id, nameEn: categories.nameEn }).from(categories).where(eq(categories.tenantId, tenantId));
    const catId = new Map(cats.map((c) => [c.nameEn.trim().toLowerCase(), c.id]));
    const newCats: Array<{ nameEn: string; nameAr: string }> = [];
    const pending = new Set<string>();
    for (const p of plans) {
      const key = p.categoryEn.trim().toLowerCase();
      if (catId.has(key) || pending.has(key)) continue;
      pending.add(key);
      newCats.push({ nameEn: p.categoryEn, nameAr: p.categoryAr ?? p.categoryEn });
    }
    if (newCats.length > 0) {
      const [{ top }] = await tx.select({ top: max(categories.sortOrder) }).from(categories).where(eq(categories.tenantId, tenantId));
      const base = (top ?? -1) + 1;
      const inserted = await tx.insert(categories).values(newCats.map((c, i) => ({ tenantId, ...c, sortOrder: base + i }))).returning();
      for (const c of inserted) {
        catId.set(c.nameEn.trim().toLowerCase(), c.id);
        events.push(event({ action: "catalog.category.created", entityType: "category", entityId: c.id, summary: `Category "${c.nameEn}" created`, metadata: meta() }));
      }
    }
    const categoryOf = (p: ProductPlan) => catId.get(p.categoryEn.trim().toLowerCase())!;

    // Creates.
    const productIdBySku = new Map<string, string>();
    const creates = plans.filter((p) => !p.existing);
    for (const batch of chunks(creates)) {
      const inserted = await tx.insert(products).values(batch.map((p) => ({
        tenantId, categoryId: categoryOf(p), sku: p.sku, nameEn: p.nameEn, nameAr: p.nameAr,
        descriptionEn: p.descriptionEn, descriptionAr: p.descriptionAr,
        basePrice: p.price, isPublished: p.published ?? false, brand: p.brand,
      }))).returning({ id: products.id, sku: products.sku, nameEn: products.nameEn, basePrice: products.basePrice });
      for (const row of inserted) {
        productIdBySku.set(row.sku!, row.id);
        events.push(event({
          action: "catalog.product.created", entityType: "product", entityId: row.id,
          summary: `Product "${row.nameEn}" created by import`, metadata: meta({ basePrice: row.basePrice, sku: row.sku }),
        }));
      }
    }

    // Updates: only products where something actually changed, each with its before → after.
    type Update = { id: string; categoryId: string; nameEn: string; nameAr: string; basePrice: string; descriptionEn: string | null; descriptionAr: string | null; isPublished: boolean; brand: string | null };
    const updates: Update[] = [];
    for (const p of plans.filter((x) => x.existing)) {
      const before = lockedProducts.get(p.existing!.id)!;
      productIdBySku.set(p.sku, before.id);
      const after: Update = {
        id: before.id, categoryId: categoryOf(p), nameEn: p.nameEn, nameAr: p.nameAr,
        basePrice: samePrice(before.basePrice, p.price) ? before.basePrice : p.price,
        descriptionEn: p.descriptionEn ?? before.descriptionEn, descriptionAr: p.descriptionAr ?? before.descriptionAr,
        isPublished: p.published ?? before.isPublished, brand: p.brand ?? before.brand,
      };
      const { id: _id, ...fields } = after;
      const changes = diff(before as unknown as Record<string, unknown>, fields);
      if (Object.keys(changes).length === 0) continue;
      updates.push(after);
      events.push(event({
        action: "catalog.product.updated", entityType: "product", entityId: before.id,
        summary: `Product "${after.nameEn}" updated by import`, metadata: meta({ sku: p.sku, changes }),
      }));
      if (changes.basePrice) {
        events.push(event({
          action: "catalog.product.price_changed", entityType: "product", entityId: before.id,
          summary: `Price ${before.basePrice} → ${after.basePrice}`, metadata: meta({ before: before.basePrice, after: after.basePrice }),
        }));
      }
    }
    for (const batch of chunks(updates)) {
      const values = sql.join(batch.map((u) => sql`(${u.id}::uuid, ${u.categoryId}::uuid, ${u.nameEn}::text, ${u.nameAr}::text, ${u.basePrice}::numeric, ${u.descriptionEn}::text, ${u.descriptionAr}::text, ${u.isPublished}::boolean, ${u.brand}::text)`), sql`, `);
      await tx.execute(sql`
        UPDATE products AS p SET category_id = v.category_id, name_en = v.name_en, name_ar = v.name_ar,
          base_price = v.base_price, description_en = v.description_en, description_ar = v.description_ar,
          is_published = v.is_published, brand = v.brand
        FROM (VALUES ${values}) AS v(id, category_id, name_en, name_ar, base_price, description_en, description_ar, is_published, brand)
        WHERE p.id = v.id AND p.tenant_id = ${tenantId}`);
    }

    // Variants: matched by variant SKU within the product; new ones appended.
    const variantInserts: Array<typeof productVariants.$inferInsert> = [];
    const variantUpdates: Array<{ id: string; nameEn: string; nameAr: string; price: string }> = [];
    for (const p of plans) {
      if (p.variants.length === 0) continue;
      const productId = productIdBySku.get(p.sku)!;
      const current = p.existing ? lockedVariants.filter((v) => v.productId === productId) : [];
      let order = current.length;
      for (const v of p.variants) {
        const match = current.find((c) => c.sku === v.sku);
        if (!match) {
          variantInserts.push({ tenantId, productId, sku: v.sku, nameEn: v.nameEn, nameAr: v.nameAr, price: v.price, stockQuantity: null, sortOrder: order++ });
          continue;
        }
        const price = samePrice(match.price, v.price) ? match.price : v.price;
        const changes = diff(match as unknown as Record<string, unknown>, { nameEn: v.nameEn, nameAr: v.nameAr, price });
        if (Object.keys(changes).length === 0) continue;
        variantUpdates.push({ id: match.id, nameEn: v.nameEn, nameAr: v.nameAr, price });
        events.push(event({
          action: "catalog.variant.upserted", entityType: "product_variant", entityId: match.id,
          summary: `Variant "${v.nameEn}" updated by import`, metadata: meta({ productId, sku: v.sku, changes }),
        }));
      }
    }
    for (const batch of chunks(variantInserts)) {
      const inserted = await tx.insert(productVariants).values(batch).returning();
      for (const row of inserted) {
        lockedVariants.push(row);
        events.push(event({
          action: "catalog.variant.upserted", entityType: "product_variant", entityId: row.id,
          summary: `Variant "${row.nameEn}" created by import`, metadata: meta({ productId: row.productId, sku: row.sku, price: row.price }),
        }));
      }
    }
    for (const batch of chunks(variantUpdates)) {
      const values = sql.join(batch.map((u) => sql`(${u.id}::uuid, ${u.nameEn}::text, ${u.nameAr}::text, ${u.price}::numeric)`), sql`, `);
      await tx.execute(sql`
        UPDATE product_variants AS pv SET name_en = v.name_en, name_ar = v.name_ar, price = v.price
        FROM (VALUES ${values}) AS v(id, name_en, name_ar, price)
        WHERE pv.id = v.id AND pv.tenant_id = ${tenantId}`);
    }

    // Stock (opt-in): each change is a ledger adjustment referencing this import.
    const source: StockSource = { refType: "catalog_import", refId: importId, note: "Spreadsheet import" };
    let stockChanges = 0;
    if (updateStock) {
      for (const p of plans) {
        const productId = productIdBySku.get(p.sku)!;
        if (p.stock !== undefined) {
          const cur = lockedProducts.get(productId);
          const changed = p.stock === null ? Boolean(cur?.trackStock) : !cur || productCurrent(cur) !== p.stock;
          if (changed) {
            await applyProductStockOnTx(tx, tenantId, productId, p.stock, audit, source);
            stockChanges++;
          }
        }
        for (const v of p.variants) {
          if (v.stock === undefined) continue;
          const row = lockedVariants.find((x) => x.productId === productId && x.sku === v.sku)!;
          if (row.stockQuantity === v.stock) continue;
          await applyVariantStockOnTx(tx, tenantId, row.id, v.stock, audit, source);
          stockChanges++;
        }
      }
    }

    const created = creates.length;
    const updated = plans.length - created;
    events.push(event({
      action: "catalog.import.applied", entityType: "catalog", entityId: tenantId,
      summary: `Spreadsheet import: ${created} created, ${updated} updated`,
      metadata: meta({ created, updated, changed: updates.length, rows: results.length, updateStock, stockChanges }),
    }));
    await recordAuditEvents(ctx, events, tx);
    await bumpCatalogVersion(tenantId, tx);
    return { created, updated };
  });
}
