import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { DomainError, type Locale } from "@/shared/errors";
import { applyPriceChange } from "@/lib/order-totals";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { branches } from "@/server/branches/schema";
import { isUuid } from "@/lib/uuid";
import { bumpCatalogVersion } from "./version";
import { branchProductAvailability, catalogVersions, categories, products, productVariants, type Product } from "./schema";

/**
 * G9 bulk edit: one change applied to many products. `previewBulkEdit` shows
 * before → after (and any error) per product and writes nothing;
 * `applyBulkEdit` recomputes from scratch — the preview is never trusted —
 * refuses if any product errors or the catalog moved since the preview, and
 * writes everything in one transaction with exactly one audit event per
 * product.
 *
 * Price changes touch the REGULAR price (`base_price`) only. Variant prices
 * and branch price overrides are left alone; sale prices (#209) are not read.
 */

export const MAX_BULK_PRODUCTS = 500;

export type BulkChange =
  | { field: "price"; mode: "set" | "percent" | "amount"; value: number }
  | { field: "category"; categoryId: string }
  | { field: "published"; value: boolean }
  | { field: "availability"; branchId: string; available: boolean };

export type BulkPreviewRow = {
  productId: string;
  name: string;
  before: string;
  after: string;
  error: string | null;
  /**
   * Price changes only: why the new base price is not what every shopper will
   * pay — the product's variants carry their own prices, or a branch overrides
   * it. Shown, not blocking.
   */
  warnings: string[];
};

export type BulkPreview = { catalogVersion: number; rows: BulkPreviewRow[]; errorCount: number; warningCount: number };

export class BulkEditError extends DomainError {
  readonly code = "bulk_edit_invalid";
  constructor(readonly reason: "empty" | "too_many" | "bad_category" | "bad_branch" | "bad_value" | "row_errors" | "stale") {
    super(`Bulk edit refused: ${reason}`);
    this.name = "BulkEditError";
  }
  messageFor(locale: Locale): string {
    const en: Record<BulkEditError["reason"], string> = {
      empty: "Select at least one product",
      too_many: `Select at most ${MAX_BULK_PRODUCTS} products at a time`,
      bad_category: "That category does not exist",
      bad_branch: "That branch does not exist",
      bad_value: "Enter a valid number",
      row_errors: "Some products cannot take this change — fix or deselect them and preview again",
      stale: "The catalog changed since the preview — preview again before applying",
    };
    const ar: Record<BulkEditError["reason"], string> = {
      empty: "اختر منتجاً واحداً على الأقل",
      too_many: `اختر ${MAX_BULK_PRODUCTS} منتج كحد أقصى في المرة الواحدة`,
      bad_category: "هذه الفئة غير موجودة",
      bad_branch: "هذا الفرع غير موجود",
      bad_value: "أدخل رقماً صالحاً",
      row_errors: "بعض المنتجات لا تقبل هذا التغيير — عدّلها أو ألغِ اختيارها ثم أعد المعاينة",
      stale: "تغيّر الكتالوج منذ المعاينة — أعد المعاينة قبل التطبيق",
    };
    return (locale === "ar" ? ar : en)[this.reason];
  }
}

type Planned = BulkPreviewRow & { product: Product | null; next: unknown };

async function plan(tx: Tx, tenantId: string, productIds: string[], change: BulkChange): Promise<Planned[]> {
  if (productIds.length === 0) throw new BulkEditError("empty");
  if (productIds.length > MAX_BULK_PRODUCTS) throw new BulkEditError("too_many");
  const ids = [...new Set(productIds)];
  if (change.field === "price" && !Number.isFinite(change.value)) throw new BulkEditError("bad_value");

  // A malformed id cannot name a product: it becomes a "not found" row rather
  // than reaching a uuid column (a database error, i.e. a 500).
  const valid = ids.filter(isUuid);
  const rows = valid.length === 0 ? [] : await tx.select().from(products).where(and(eq(products.tenantId, tenantId), inArray(products.id, valid)));
  const byId = new Map(rows.map((p) => [p.id, p]));
  const cats = await tx.select({ id: categories.id, nameEn: categories.nameEn }).from(categories).where(eq(categories.tenantId, tenantId));
  const catName = new Map(cats.map((c) => [c.id, c.nameEn]));

  if (change.field === "category" && !catName.has(change.categoryId)) throw new BulkEditError("bad_category");
  const warnings = new Map<string, string[]>();
  if (change.field === "price" && rows.length > 0) {
    const found = rows.map((p) => p.id);
    const vars = await tx.select({ productId: productVariants.productId }).from(productVariants)
      .where(and(inArray(productVariants.productId, found), eq(productVariants.isActive, true)));
    const overrides = await tx.select({ productId: branchProductAvailability.productId, branch: branches.name })
      .from(branchProductAvailability).innerJoin(branches, eq(branches.id, branchProductAvailability.branchId))
      .where(and(inArray(branchProductAvailability.productId, found), isNotNull(branchProductAvailability.priceOverride)));
    for (const id of found) {
      const w: string[] = [];
      const nv = vars.filter((v) => v.productId === id).length;
      if (nv > 0) w.push(`${nv} variant${nv === 1 ? "" : "s"} with ${nv === 1 ? "its" : "their"} own price — shoppers pay the variant price, which this does not change`);
      const ov = overrides.filter((o) => o.productId === id).map((o) => o.branch);
      if (ov.length > 0) w.push(`${ov.length} branch${ov.length === 1 ? "" : "es"} (${ov.join(", ")}) ${ov.length === 1 ? "has a price override" : "have price overrides"} — shoppers there keep paying the override`);
      warnings.set(id, w);
    }
  }
  let availability = new Map<string, boolean>();
  if (change.field === "availability") {
    if (!isUuid(change.branchId)) throw new BulkEditError("bad_branch");
    const [b] = await tx.select({ id: branches.id }).from(branches)
      .where(and(eq(branches.id, change.branchId), eq(branches.tenantId, tenantId))).limit(1);
    if (!b) throw new BulkEditError("bad_branch");
    const bpa = valid.length === 0 ? [] : await tx.select().from(branchProductAvailability)
      .where(and(eq(branchProductAvailability.branchId, change.branchId), inArray(branchProductAvailability.productId, valid)));
    availability = new Map(bpa.map((r) => [r.productId, r.isAvailable]));
  }

  return ids.map((id): Planned => {
    const p = byId.get(id) ?? null;
    if (!p) return { productId: id, name: "—", before: "", after: "", error: "Product not found", warnings: [], product: null, next: null };
    const base = { productId: id, name: p.nameEn, product: p, warnings: warnings.get(id) ?? [] };
    if (p.archivedAt) return { ...base, before: "", after: "", error: "Archived — restore it first", next: null };
    switch (change.field) {
      case "price": {
        const next = applyPriceChange(p.basePrice, change);
        const after = next.toFixed(2);
        return { ...base, before: p.basePrice, after, error: next < 0.01 ? "Price would fall below 0.01" : null, next: after };
      }
      case "category":
        return { ...base, before: catName.get(p.categoryId) ?? "—", after: catName.get(change.categoryId)!, error: null, next: change.categoryId };
      case "published":
        return { ...base, before: p.isPublished ? "published" : "draft", after: change.value ? "published" : "draft", error: null, next: change.value };
      case "availability": {
        const now = availability.get(id) ?? true;
        return { ...base, before: now ? "available" : "unavailable", after: change.available ? "available" : "unavailable", error: null, next: change.available };
      }
    }
  });
}

async function versionOnTx(tx: Tx, tenantId: string): Promise<number> {
  const [row] = await tx.select({ version: catalogVersions.version }).from(catalogVersions)
    .where(eq(catalogVersions.tenantId, tenantId)).limit(1);
  return row?.version ?? 0;
}

const strip = (r: Planned): BulkPreviewRow => ({ productId: r.productId, name: r.name, before: r.before, after: r.after, error: r.error, warnings: r.warnings });

export async function previewBulkEdit(tenantId: string, productIds: string[], change: BulkChange): Promise<BulkPreview> {
  return withTenant(tenantId, async (tx) => {
    const rows = await plan(tx, tenantId, productIds, change);
    return {
      catalogVersion: await versionOnTx(tx, tenantId), rows: rows.map(strip),
      errorCount: rows.filter((r) => r.error).length, warningCount: rows.filter((r) => r.warnings.length > 0).length,
    };
  });
}

export async function applyBulkEdit(
  tenantId: string, productIds: string[], change: BulkChange, previewedVersion: number, audit?: AuditActorInput,
): Promise<{ updated: number }> {
  return withTenant(tenantId, async (tx) => {
    // Serialise against other catalog writers for this tenant, then compare.
    await tx.select({ v: catalogVersions.version }).from(catalogVersions).where(eq(catalogVersions.tenantId, tenantId)).for("update");
    if ((await versionOnTx(tx, tenantId)) !== previewedVersion) throw new BulkEditError("stale");
    const rows = await plan(tx, tenantId, productIds, change);
    if (rows.some((r) => r.error)) throw new BulkEditError("row_errors");

    for (const r of rows) {
      const id = r.productId;
      if (change.field === "price") {
        await tx.update(products).set({ basePrice: r.next as string }).where(eq(products.id, id));
      } else if (change.field === "category") {
        await tx.update(products).set({ categoryId: change.categoryId }).where(eq(products.id, id));
      } else if (change.field === "published") {
        await tx.update(products).set({ isPublished: change.value }).where(eq(products.id, id));
      } else {
        await setAvailabilityKeepingOverride(tx, tenantId, change.branchId, id, change.available);
      }
      await recordAuditEvent(
        { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
        {
          action: "catalog.product.bulk_updated", entityType: "product", entityId: id,
          summary: `Bulk edit: ${change.field} ${r.before} → ${r.after}`,
          metadata: {
            roleKey: audit?.roleKey ?? null, field: change.field, before: r.before, after: r.after,
            ...(change.field === "price" ? { mode: change.mode, value: change.value } : {}),
            ...(change.field === "availability" ? { branchId: change.branchId } : {}),
          },
          actorType: audit?.actorType,
        },
        tx,
      );
    }
    await bumpCatalogVersion(tenantId, tx);
    return { updated: rows.length };
  });
}

/**
 * Availability at one branch without losing a price override: "unavailable"
 * upserts the flag and keeps any override; "available" flips an existing row
 * back, or deletes it when it carried nothing else (no row = available at the
 * base price, the same shape setBranchAvailability leaves). Runs on
 * applyBulkEdit's transaction, beside its per-product event.
 */
async function setAvailabilityKeepingOverride(tx: Tx, tenantId: string, branchId: string, productId: string, available: boolean): Promise<void> {
  const [row] = await tx.select().from(branchProductAvailability)
    .where(and(eq(branchProductAvailability.branchId, branchId), eq(branchProductAvailability.productId, productId))).limit(1);
  if (available) {
    if (!row) return;
    if (row.priceOverride === null) await tx.delete(branchProductAvailability).where(eq(branchProductAvailability.id, row.id));
    else await tx.update(branchProductAvailability).set({ isAvailable: true }).where(eq(branchProductAvailability.id, row.id));
    return;
  }
  if (row) await tx.update(branchProductAvailability).set({ isAvailable: false }).where(eq(branchProductAvailability.id, row.id));
  else await tx.insert(branchProductAvailability).values({ tenantId, branchId, productId, isAvailable: false });
}
