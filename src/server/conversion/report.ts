/**
 * Uptake per conversion tool over a period (conversion spec §7), from the
 * records each tool leaves: order_promotions (quantity offers, the exit
 * offer's coupon), order_item_bundles (bundles), conversion_events
 * (cross-sell adds, post-purchase orders). Cancelled and rejected orders are
 * left out. The badges and the recent-orders popup record nothing, so they
 * are not measured.
 */
import { sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getConversionSettings } from "./settings";

export type ConversionUptake = {
  quantityOffers: { orders: number; discount: string };
  bundles: { sold: number; orders: number; discount: string };
  crossSell: { adds: number; orders: number };
  postPurchase: { orders: number; revenue: string };
  exitOffer: { code: string | null; orders: number; discount: string };
};

const LIVE = sql`o.status NOT IN ('cancelled', 'rejected')`;

export async function conversionUptake(tenantId: string, from: Date, to: Date): Promise<ConversionUptake> {
  const exitCode = (await getConversionSettings(tenantId)).exitOffer.couponCode;
  const f = from.toISOString();
  const t = to.toISOString();
  return withTenant(tenantId, async (tx) => {
    const one = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => (await tx.execute<T>(q)).rows[0];
    const qo = await one<{ orders: number; discount: string }>(sql`
      SELECT count(DISTINCT op.order_id)::int AS orders, coalesce(sum(op.line_discount), 0)::numeric(12,2)::text AS discount
      FROM order_promotions op JOIN orders o ON o.id = op.order_id
      WHERE op.type = 'quantity_tiers' AND o.placed_at >= ${f}::timestamptz AND o.placed_at < ${t}::timestamptz AND ${LIVE}`);
    const bu = await one<{ sold: number; orders: number; discount: string }>(sql`
      SELECT coalesce(sum(g.qty), 0)::int AS sold, count(DISTINCT g.order_id)::int AS orders, coalesce(sum(g.discount), 0)::numeric(12,2)::text AS discount
      FROM (
        SELECT b.order_id, b.bundle_line, max(b.bundle_quantity) AS qty, sum(b.bundle_discount) AS discount
        FROM order_item_bundles b JOIN orders o ON o.id = b.order_id
        WHERE o.placed_at >= ${f}::timestamptz AND o.placed_at < ${t}::timestamptz AND ${LIVE}
        GROUP BY b.order_id, b.bundle_line
      ) g`);
    const cs = await one<{ adds: number; orders: number }>(sql`
      SELECT count(*)::int AS adds, count(DISTINCT e.order_id)::int AS orders
      FROM conversion_events e JOIN orders o ON o.id = e.order_id
      WHERE e.kind = 'cross_sell_added' AND o.placed_at >= ${f}::timestamptz AND o.placed_at < ${t}::timestamptz AND ${LIVE}`);
    const pp = await one<{ orders: number; revenue: string }>(sql`
      SELECT count(*)::int AS orders, coalesce(sum(o.total), 0)::numeric(12,2)::text AS revenue
      FROM conversion_events e JOIN orders o ON o.id = e.order_id
      WHERE e.kind = 'post_purchase_accepted' AND o.placed_at >= ${f}::timestamptz AND o.placed_at < ${t}::timestamptz AND ${LIVE}`);
    const ex = exitCode
      ? await one<{ orders: number; discount: string }>(sql`
          SELECT count(DISTINCT op.order_id)::int AS orders,
                 coalesce(sum(op.line_discount + op.delivery_discount), 0)::numeric(12,2)::text AS discount
          FROM order_promotions op JOIN orders o ON o.id = op.order_id
          WHERE op.code = ${exitCode} AND o.placed_at >= ${f}::timestamptz AND o.placed_at < ${t}::timestamptz AND ${LIVE}`)
      : { orders: 0, discount: "0.00" };
    return {
      quantityOffers: { orders: qo.orders, discount: qo.discount },
      bundles: { sold: bu.sold, orders: bu.orders, discount: bu.discount },
      crossSell: { adds: cs.adds, orders: cs.orders },
      postPurchase: { orders: pp.orders, revenue: pp.revenue },
      exitOffer: { code: exitCode, orders: ex.orders, discount: ex.discount },
    };
  });
}
