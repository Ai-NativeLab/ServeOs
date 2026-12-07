/**
 * Cross-sell (conversion spec §4): merchant-chosen related products, with a
 * fallback of "often bought together" computed from the store's own
 * completed orders — never an invented pairing.
 */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { products } from "@/server/catalog/schema";
import { isUuid } from "@/lib/uuid";
import { productRelated } from "./schema";
import { CrossSellError } from "./errors";
import { SUGGESTIONS_SHOWN } from "@/lib/cross-sell";

export { cartSuggestions } from "@/lib/cross-sell";

export const MAX_RELATED = 8;
const TOGETHER_WINDOW_DAYS = 90;
const TOGETHER_ORDERS_SCANNED = 500;
const TOGETHER_MIN_ORDERS = 2;

/** Replaces a product's related products. Audited as `cross_sell.related_set`. */
export async function setRelatedProducts(
  tenantId: string, productId: string, relatedIds: string[], audit?: AuditActorInput,
): Promise<string[]> {
  const ids = [...new Set(relatedIds)];
  if (!isUuid(productId) || !ids.every(isUuid)) throw new CrossSellError("unknown product");
  if (ids.length > MAX_RELATED) throw new CrossSellError(`at most ${MAX_RELATED} related products`);
  if (ids.includes(productId)) throw new CrossSellError("a product cannot be related to itself");
  return withTenant(tenantId, async (tx) => {
    const found = await tx.select({ id: products.id }).from(products).where(inArray(products.id, [productId, ...ids]));
    if (found.length !== ids.length + 1) throw new CrossSellError("unknown product");
    await tx.delete(productRelated).where(eq(productRelated.productId, productId));
    if (ids.length > 0) {
      await tx.insert(productRelated).values(ids.map((relatedProductId, sortOrder) => ({ tenantId, productId, relatedProductId, sortOrder })));
    }
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: "cross_sell.related_set", entityType: "product", entityId: productId,
        summary: `Related products set (${ids.length})`,
        metadata: { relatedProductIds: ids, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType,
      },
      tx,
    );
    return ids;
  });
}

/** Every product's merchant-chosen related products, in the merchant's order. */
export async function listRelatedProducts(tenantId: string): Promise<Record<string, string[]>> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(productRelated).orderBy(asc(productRelated.productId), asc(productRelated.sortOrder)),
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.productId] ??= []).push(r.relatedProductId);
  return out;
}

/**
 * "Often bought together": for each product, the products that appeared in
 * the same COMPLETED orders most often — the most recent orders of the last
 * 90 days, at least 2 shared orders. Real orders only; nothing is invented.
 */
export async function oftenBoughtTogether(tenantId: string, now = new Date()): Promise<Record<string, string[]>> {
  const since = new Date(now.getTime() - TOGETHER_WINDOW_DAYS * 86_400_000);
  const rows = await withTenant(tenantId, (tx) => tx.execute<{ a: string; b: string; n: number }>(sql`
    WITH recent AS (
      SELECT id FROM orders
      WHERE status = 'completed' AND placed_at >= ${since.toISOString()}::timestamptz
      ORDER BY placed_at DESC
      LIMIT ${TOGETHER_ORDERS_SCANNED}
    ), pairs AS (
      -- Two components of the same bundle line were not chosen together by
      -- the shopper — the merchant put them together — so they never pair.
      SELECT DISTINCT x.order_id, x.product_id AS a, y.product_id AS b
      FROM order_items x
      JOIN order_items y ON y.order_id = x.order_id AND y.product_id <> x.product_id
      LEFT JOIN order_item_bundles bx ON bx.order_item_id = x.id
      LEFT JOIN order_item_bundles by_ ON by_.order_item_id = y.id
      WHERE x.order_id IN (SELECT id FROM recent)
        AND (bx.bundle_line IS NULL OR by_.bundle_line IS NULL OR bx.bundle_line <> by_.bundle_line)
    )
    SELECT a, b, count(*)::int AS n FROM pairs
    GROUP BY a, b
    HAVING count(*) >= ${TOGETHER_MIN_ORDERS}
    ORDER BY a, n DESC, b
  `));
  const out: Record<string, string[]> = {};
  for (const r of rows.rows) {
    const list = (out[r.a] ??= []);
    if (list.length < SUGGESTIONS_SHOWN) list.push(r.b);
  }
  return out;
}

/**
 * What each product suggests: the merchant's choice, else — only when the
 * store turned the fallback on — what is often bought together.
 */
export async function crossSellMap(tenantId: string, opts: { oftenBoughtTogether: boolean; now?: Date }): Promise<Record<string, string[]>> {
  const [chosen, together] = await Promise.all([
    listRelatedProducts(tenantId),
    opts.oftenBoughtTogether ? oftenBoughtTogether(tenantId, opts.now) : Promise.resolve({}),
  ]);
  return { ...together, ...chosen };
}
