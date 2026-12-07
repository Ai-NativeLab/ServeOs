/**
 * Honest urgency (conversion spec §0, §6). Every element is computed from a
 * real record of the store at the moment it is served — never a visitor
 * count, never a stock figure chosen to look scarce, never a name.
 */
import { and, count, desc, eq, exists, gte, inArray, isNotNull, lte, gt, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { deliveryAreas } from "@/server/branches/schema";

/**
 * The low-stock badge per product: tracked products with 0 < stock ≤
 * threshold. The value is the count only when the store chose to show counts
 * ("Only 3 left"); otherwise null — the page learns that the product is low,
 * never how many the store holds (review #237).
 */
export async function lowStockBadges(
  tenantId: string, opts: { threshold: number | null; showCount: boolean },
): Promise<Record<string, number | null>> {
  const { threshold } = opts;
  if (threshold === null) return {};
  const rows = await withTenant(tenantId, (tx) => tx.select({ id: products.id, stock: products.stockQuantity }).from(products)
    .where(and(eq(products.trackStock, true), eq(products.isPublished, true), isNotNull(products.stockQuantity),
      gt(products.stockQuantity, 0), lte(products.stockQuantity, threshold))));
  return Object.fromEntries(rows.map((r) => [r.id, opts.showCount ? (r.stock as number) : null]));
}

/**
 * One "recently ordered" notice: a product from a real COMPLETED order of
 * this store, where it went (the delivery area, never an address), and how
 * long ago, to the hour. Deliberately no field that could name or reach a
 * customer.
 */
export type RecentOrderNotice = {
  productNameEn: string; productNameAr: string;
  areaNameEn: string | null; areaNameAr: string | null;
  hoursAgo: number;
};

export const RECENT_NOTICES_MAX = 10;
/** Below this many qualifying orders in the window the popup shows nothing:
 *  in a quiet store one notice is close to naming one shopper. */
export const RECENT_MIN_ORDERS = 5;
/** An area is named only when at least this many qualifying orders went there. */
export const RECENT_MIN_AREA_ORDERS = 3;

/**
 * The store's recent completed orders as notices (conversion spec §6), with
 * the privacy floor the review asked for: a prescription-only product is
 * never shown (nor does its order count); nothing at all below five
 * qualifying orders in the window; an area only when three or more of them
 * went there; and the time rounded to the hour.
 */
export async function recentOrderNotices(tenantId: string, windowHours: number, now = new Date()): Promise<RecentOrderNotice[]> {
  const since = new Date(now.getTime() - windowHours * 3_600_000);
  return withTenant(tenantId, async (tx) => {
    // An order qualifies through a line of a product that is not prescription-only.
    const showable = and(eq(orderItems.orderId, orders.id), eq(products.requiresPrescription, false));
    const qualifies = and(
      eq(orders.status, "completed"), gte(orders.placedAt, since), lte(orders.placedAt, now),
      exists(tx.select({ one: sql`1` }).from(orderItems).innerJoin(products, eq(products.id, orderItems.productId)).where(showable)),
    );
    const byArea = await tx.select({ areaId: orders.deliveryAreaId, n: count() }).from(orders).where(qualifies).groupBy(orders.deliveryAreaId);
    const total = byArea.reduce((sum, r) => sum + Number(r.n), 0);
    if (total < RECENT_MIN_ORDERS) return [];
    const namedAreas = new Set(byArea.flatMap((r) => (r.areaId && Number(r.n) >= RECENT_MIN_AREA_ORDERS ? [r.areaId] : [])));

    const recent = await tx.select({
      id: orders.id, placedAt: orders.placedAt, areaId: orders.deliveryAreaId, areaName: orders.deliveryAreaNameSnapshot,
    }).from(orders).where(qualifies).orderBy(desc(orders.placedAt)).limit(RECENT_NOTICES_MAX);
    const items = await tx.select({ orderId: orderItems.orderId, nameEn: orderItems.nameEn, nameAr: orderItems.nameAr })
      .from(orderItems).innerJoin(products, eq(products.id, orderItems.productId))
      .where(and(inArray(orderItems.orderId, recent.map((o) => o.id)), eq(products.requiresPrescription, false)));
    const areaIds = [...namedAreas];
    const areas = areaIds.length > 0
      ? await tx.select({ id: deliveryAreas.id, nameAr: deliveryAreas.nameAr }).from(deliveryAreas).where(inArray(deliveryAreas.id, areaIds))
      : [];
    return recent.flatMap((o): RecentOrderNotice[] => {
      const item = items.find((i) => i.orderId === o.id);
      if (!item) return [];
      const named = o.areaId !== null && namedAreas.has(o.areaId);
      return [{
        productNameEn: item.nameEn, productNameAr: item.nameAr,
        areaNameEn: named ? o.areaName ?? null : null,
        areaNameAr: named ? areas.find((a) => a.id === o.areaId)?.nameAr ?? o.areaName ?? null : null,
        hoursAgo: Math.max(1, Math.round((now.getTime() - o.placedAt.getTime()) / 3_600_000)),
      }];
    });
  });
}
