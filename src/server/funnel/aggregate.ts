import { sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { normalizeCampaign, normalizeSource } from "@/lib/funnel/labels";

/**
 * The funnel's aggregate queries (G14, spec A8, A9), written once and used
 * both to roll closed days into the daily tables and to aggregate the
 * not-yet-rolled days live in reports, so the two can never disagree.
 *
 * Every query covers one store over a half-open window of LOCAL days
 * [fromDay, toDay) in the store's time zone `tz`. Callers run them inside
 * `withTenant`.
 *
 * DEFINITIONS (documented in the spec, A9):
 *  - a SESSION belongs to the local day it STARTED (its first event), however
 *    long it runs past midnight; a session counts in the funnel once it has a
 *    `visit` (one per session, enforced by a unique index);
 *  - `visits` = sessions that started that day; `view/cart/checkout/order
 *    sessions` = those of them that reached the step, at any time;
 *  - `product_views`, `add_to_carts`, `checkout_starts` = events ON that day;
 *  - orders (`orderDayRows`) belong to their local PLACEMENT day: placed = web
 *    orders placed that day, completed = those of them now completed, net
 *    revenue = `NET_REVENUE_SQL` summed over the completed ones.
 */
export type DayWindow = { tenantId: string; tz: string; fromDay: string; toDay: string };

const fromTs = (w: DayWindow) => sql`(${w.fromDay}::date::timestamp AT TIME ZONE ${w.tz})`;
const toTs = (w: DayWindow) => sql`(${w.toDay}::date::timestamp AT TIME ZONE ${w.tz})`;
const windowWhere = (w: DayWindow) => sql`
  tenant_id = ${w.tenantId} AND occurred_at >= ${fromTs(w)} AND occurred_at < ${toTs(w)}`;
const localDay = (w: DayWindow, col: SQL = sql`occurred_at`) => sql`(${col} AT TIME ZONE ${w.tz})::date`;

/** Per day: visited sessions that started then and the steps they reached, plus that day's event counts. */
export function dailySelect(w: DayWindow): SQL {
  return sql`
    WITH sessions AS (
      SELECT ${localDay(w, sql`MIN(occurred_at)`)} AS day,
        bool_or(event = 'product_view') AS viewed, bool_or(event = 'add_to_cart') AS carted,
        bool_or(event = 'checkout_start') AS checked_out, bool_or(event = 'order_placed') AS ordered
      FROM funnel_events
      -- A day of slack before the window so a session's true start is seen.
      WHERE tenant_id = ${w.tenantId} AND session_id IS NOT NULL
        AND occurred_at >= ${fromTs(w)} - interval '1 day'
      GROUP BY session_id
      HAVING bool_or(event = 'visit') AND MIN(occurred_at) >= ${fromTs(w)} AND MIN(occurred_at) < ${toTs(w)}
    ), s AS (
      SELECT day, COUNT(*)::int AS visits,
        COUNT(*) FILTER (WHERE viewed)::int AS view_sessions,
        COUNT(*) FILTER (WHERE carted)::int AS cart_sessions,
        COUNT(*) FILTER (WHERE checked_out)::int AS checkout_sessions,
        COUNT(*) FILTER (WHERE ordered)::int AS order_sessions
      FROM sessions GROUP BY day
    ), e AS (
      SELECT ${localDay(w)} AS day,
        COUNT(*) FILTER (WHERE event = 'product_view')::int AS product_views,
        COUNT(*) FILTER (WHERE event = 'add_to_cart')::int AS add_to_carts,
        COUNT(*) FILTER (WHERE event = 'checkout_start')::int AS checkout_starts
      FROM funnel_events WHERE ${windowWhere(w)} GROUP BY 1
    )
    SELECT COALESCE(s.day, e.day) AS day,
      COALESCE(s.visits, 0) AS visits, COALESCE(s.view_sessions, 0) AS view_sessions,
      COALESCE(s.cart_sessions, 0) AS cart_sessions, COALESCE(s.checkout_sessions, 0) AS checkout_sessions,
      COALESCE(s.order_sessions, 0) AS order_sessions, COALESCE(e.product_views, 0) AS product_views,
      COALESCE(e.add_to_carts, 0) AS add_to_carts, COALESCE(e.checkout_starts, 0) AS checkout_starts
    FROM s FULL OUTER JOIN e ON e.day = s.day`;
}

export function productSelect(w: DayWindow): SQL {
  return sql`
    SELECT ${localDay(w)} AS day, product_id,
      COUNT(*) FILTER (WHERE event = 'product_view')::int AS views,
      COUNT(*) FILTER (WHERE event = 'add_to_cart')::int AS add_to_carts
    FROM funnel_events
    WHERE ${windowWhere(w)} AND product_id IS NOT NULL AND event IN ('product_view', 'add_to_cart')
    GROUP BY 1, 2`;
}

/** Visits per (already normalised) source and campaign, by the visit's day. */
export function sourceSelect(w: DayWindow): SQL {
  return sql`
    SELECT ${localDay(w)} AS day, COALESCE(source, 'direct') AS source, COALESCE(campaign, '') AS campaign,
      COUNT(*)::int AS visits
    FROM funnel_events
    WHERE ${windowWhere(w)} AND event = 'visit'
    GROUP BY 1, 2, 3`;
}

/**
 * NET REVENUE of one order, from its stored figures (spec A9):
 *
 *   goods  = (total − VAT − delivery fee) × subtotal ÷ (subtotal + service charge)
 *            — the goods value after discounts (`subtotal` is already
 *            discounted), excluding VAT, delivery and the service charge, in
 *            both VAT modes (prices including VAT or VAT added on top);
 *   net    = goods × (1 − refunded ÷ (total − VAT))
 *            — refunds (`total_amount − vat_amount`, the money handed back net
 *            of its VAT, delivery included when it was returned) taken from the
 *            goods in proportion to the order's whole net value, so a full
 *            refund of a delivery order nets to exactly 0, never below.
 */
const NET_REVENUE_SQL = sql`ROUND(GREATEST(0,
  ((o.total - o.vat_amount - o.delivery_fee) * o.subtotal / NULLIF(o.subtotal + COALESCE(o.service_charge_amount, 0), 0))
  * (1 - LEAST(1, COALESCE(r.refunded, 0) / NULLIF(o.total - o.vat_amount, 0)))
), 2)`;

export type OrderDayRow = { day: string; source: string; campaign: string; ordersPlaced: number; ordersCompleted: number; netRevenue: number };

/**
 * Web orders by local placement day and normalised source / campaign, for the
 * given days (or the whole window). Labels are normalised here, with personal
 * data dropped, because `order_attribution` keeps the campaign as captured.
 */
export async function orderDayRows(tx: Tx, w: DayWindow, onlyDays?: string[]): Promise<OrderDayRow[]> {
  if (onlyDays && onlyDays.length === 0) return [];
  const dayFilter = onlyDays
    ? sql`AND ${localDay(w, sql`o.placed_at`)} = ANY(${`{${onlyDays.join(",")}}`}::date[])`
    : sql`AND o.placed_at >= ${fromTs(w)} AND o.placed_at < ${toTs(w)}`;
  const { rows } = await tx.execute<{ day: string; source: string | null; campaign: string | null; completed: boolean; net: string | null }>(sql`
    SELECT ${localDay(w, sql`o.placed_at`)}::text AS day, a.source, a.utm_campaign AS campaign,
      (o.status = 'completed') AS completed,
      CASE WHEN o.status = 'completed' THEN ${NET_REVENUE_SQL} END AS net
    FROM orders o
    LEFT JOIN order_attribution a ON a.order_id = o.id
    LEFT JOIN (SELECT order_id, SUM(total_amount - vat_amount) AS refunded FROM refunds
               WHERE tenant_id = ${w.tenantId} GROUP BY order_id) r ON r.order_id = o.id
    WHERE o.tenant_id = ${w.tenantId} AND o.channel = 'web' ${dayFilter}`);
  const groups = new Map<string, OrderDayRow & { cents: number }>();
  for (const r of rows) {
    const source = normalizeSource(r.source);
    const campaign = normalizeCampaign(r.campaign) ?? "";
    const key = `${r.day}\u0000${source}\u0000${campaign}`;
    const g = groups.get(key) ?? { day: r.day, source, campaign, ordersPlaced: 0, ordersCompleted: 0, netRevenue: 0, cents: 0 };
    g.ordersPlaced += 1;
    if (r.completed) {
      g.ordersCompleted += 1;
      g.cents += Math.round(Number(r.net ?? 0) * 100);
    }
    groups.set(key, g);
  }
  return [...groups.values()].map(({ cents, ...g }) => ({ ...g, netRevenue: cents / 100 }));
}
