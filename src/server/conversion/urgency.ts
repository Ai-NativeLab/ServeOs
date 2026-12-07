/**
 * Honest urgency (conversion spec §0, §6). Every element is computed from a
 * real record of the store at the moment it is served — never a visitor
 * count, never a stock figure chosen to look scarce, never a name.
 */
import { and, desc, eq, gte, inArray, isNotNull, lte, gt } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { deliveryAreas } from "@/server/branches/schema";

/** "Only N left": tracked products with 0 < stock ≤ threshold, by product id. */
export async function lowStockCounts(tenantId: string, threshold: number | null): Promise<Record<string, number>> {
  if (threshold === null) return {};
  const rows = await withTenant(tenantId, (tx) => tx.select({ id: products.id, stock: products.stockQuantity }).from(products)
    .where(and(eq(products.trackStock, true), eq(products.isPublished, true), isNotNull(products.stockQuantity),
      gt(products.stockQuantity, 0), lte(products.stockQuantity, threshold))));
  return Object.fromEntries(rows.map((r) => [r.id, r.stock as number]));
}

/**
 * One "recently ordered" notice: a product from a real COMPLETED order of
 * this store, where it went (the delivery area, never an address), and how
 * long ago. Deliberately no field that could name or reach a customer.
 */
export type RecentOrderNotice = {
  productNameEn: string; productNameAr: string;
  areaNameEn: string | null; areaNameAr: string | null;
  minutesAgo: number;
};

export const RECENT_NOTICES_MAX = 10;

export async function recentOrderNotices(tenantId: string, windowHours: number, now = new Date()): Promise<RecentOrderNotice[]> {
  const since = new Date(now.getTime() - windowHours * 3_600_000);
  return withTenant(tenantId, async (tx) => {
    const recent = await tx.select({
      id: orders.id, placedAt: orders.placedAt, areaId: orders.deliveryAreaId, areaName: orders.deliveryAreaNameSnapshot,
    }).from(orders)
      .where(and(eq(orders.status, "completed"), gte(orders.placedAt, since), lte(orders.placedAt, now)))
      .orderBy(desc(orders.placedAt)).limit(RECENT_NOTICES_MAX);
    if (recent.length === 0) return [];
    const items = await tx.select({ orderId: orderItems.orderId, nameEn: orderItems.nameEn, nameAr: orderItems.nameAr })
      .from(orderItems).where(inArray(orderItems.orderId, recent.map((o) => o.id)));
    const areaIds = [...new Set(recent.flatMap((o) => (o.areaId ? [o.areaId] : [])))];
    const areas = areaIds.length > 0
      ? await tx.select({ id: deliveryAreas.id, nameAr: deliveryAreas.nameAr }).from(deliveryAreas).where(inArray(deliveryAreas.id, areaIds))
      : [];
    return recent.flatMap((o): RecentOrderNotice[] => {
      const item = items.find((i) => i.orderId === o.id);
      if (!item) return [];
      return [{
        productNameEn: item.nameEn, productNameAr: item.nameAr,
        areaNameEn: o.areaName ?? null,
        areaNameAr: o.areaId ? areas.find((a) => a.id === o.areaId)?.nameAr ?? o.areaName ?? null : null,
        minutesAgo: Math.max(0, Math.round((now.getTime() - o.placedAt.getTime()) / 60_000)),
      }];
    });
  });
}
