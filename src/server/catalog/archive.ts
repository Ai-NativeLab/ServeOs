import { and, count, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orderItems } from "@/server/ordering/schema";
import { bumpCatalogVersion } from "./version";
import { products, type Product } from "./schema";
import { ProductNotFoundError } from "./errors";
// A cycle with ./service (which reads countLiveProducts from here) — safe:
// both sides only call each other at run time, never while loading.
import { assertCanAddProducts } from "./service";

/**
 * G9: archive replaces delete. An archived product leaves every shopper and
 * till surface but its row stays, so order lines, reports, stock movements,
 * inventory links and fiscal tax codes that point at it keep resolving.
 */

function auditCtx(tenantId: string, audit?: AuditActorInput) {
  return { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() };
}

/** Products that count toward the plan's product quota: the live (non-archived) ones. */
export async function countLiveProducts(tx: Tx, tenantId: string): Promise<number> {
  const [{ value }] = await tx.select({ value: count() }).from(products)
    .where(and(eq(products.tenantId, tenantId), isNull(products.archivedAt)));
  return Number(value);
}

/** Whether any order line on any channel (web, POS, WhatsApp) ever sold this product. */
export async function productHasSales(tenantId: string, productId: string): Promise<boolean> {
  return withTenant(tenantId, (tx) => productHasSalesOnTx(tx, productId));
}

export async function productHasSalesOnTx(tx: Tx, productId: string): Promise<boolean> {
  const [row] = await tx.select({ id: orderItems.id }).from(orderItems).where(eq(orderItems.productId, productId)).limit(1);
  return Boolean(row);
}

export async function archiveProduct(tenantId: string, productId: string, audit?: AuditActorInput): Promise<Product> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(products)
      .set({ archivedAt: new Date(), isPublished: false })
      .where(and(eq(products.id, productId), eq(products.tenantId, tenantId), isNull(products.archivedAt)))
      .returning();
    if (!row) throw new ProductNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "catalog.product.archived", entityType: "product", entityId: row.id,
      summary: `Product "${row.nameEn}" archived`, metadata: { roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
    return row;
  });
}

/** Back to the active list as a DRAFT — the merchant re-checks it before republishing. */
export async function restoreProduct(tenantId: string, productId: string, audit?: AuditActorInput): Promise<Product> {
  await assertCanAddProducts(tenantId, 1);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(products)
      .set({ archivedAt: null })
      .where(and(eq(products.id, productId), eq(products.tenantId, tenantId), isNotNull(products.archivedAt)))
      .returning();
    if (!row) throw new ProductNotFoundError();
    await recordAuditEvent(auditCtx(tenantId, audit), {
      action: "catalog.product.restored", entityType: "product", entityId: row.id,
      summary: `Product "${row.nameEn}" restored as a draft`, metadata: { roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    }, tx);
    await bumpCatalogVersion(tenantId, tx);
    return row;
  });
}

export type ArchivedProduct = Product & { hasSales: boolean };

export async function listArchivedProducts(tenantId: string): Promise<ArchivedProduct[]> {
  return withTenant(tenantId, async (tx) => {
    const rows = await tx.select().from(products)
      .where(and(eq(products.tenantId, tenantId), isNotNull(products.archivedAt)))
      .orderBy(desc(products.archivedAt));
    const out: ArchivedProduct[] = [];
    for (const r of rows) out.push({ ...r, hasSales: await productHasSalesOnTx(tx, r.id) });
    return out;
  });
}
