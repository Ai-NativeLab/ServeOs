import { sql, type SQL } from "drizzle-orm";

/**
 * The funnel's aggregate queries (G14, spec A8, A9), written once and used
 * both to roll closed days into the daily tables and to aggregate the
 * not-yet-rolled days live in reports, so the two can never disagree.
 *
 * Every query reads `funnel_events` for one store over a half-open window of
 * LOCAL days [fromDay, toDay) in the store's time zone `tz`, grouped by local
 * day. Callers run them inside `withTenant`.
 */
export type DayWindow = { tenantId: string; tz: string; fromDay: string; toDay: string };

const windowWhere = (w: DayWindow) => sql`
  tenant_id = ${w.tenantId}
  AND occurred_at >= (${w.fromDay}::date::timestamp AT TIME ZONE ${w.tz})
  AND occurred_at <  (${w.toDay}::date::timestamp AT TIME ZONE ${w.tz})`;

const localDay = (w: DayWindow) => sql`(occurred_at AT TIME ZONE ${w.tz})::date`;

export function dailySelect(w: DayWindow): SQL {
  return sql`
    SELECT ${localDay(w)} AS day,
      COUNT(*) FILTER (WHERE event = 'visit')::int AS visits,
      COUNT(DISTINCT session_id) FILTER (WHERE event = 'product_view')::int AS view_sessions,
      COUNT(DISTINCT session_id) FILTER (WHERE event = 'add_to_cart')::int AS cart_sessions,
      COUNT(DISTINCT session_id) FILTER (WHERE event = 'checkout_start')::int AS checkout_sessions,
      COUNT(DISTINCT COALESCE(session_id, order_id)) FILTER (WHERE event = 'order_placed')::int AS order_sessions,
      COUNT(*) FILTER (WHERE event = 'product_view')::int AS product_views,
      COUNT(*) FILTER (WHERE event = 'add_to_cart')::int AS add_to_carts,
      COUNT(*) FILTER (WHERE event = 'checkout_start')::int AS checkout_starts,
      COUNT(*) FILTER (WHERE event = 'order_placed')::int AS orders_placed,
      COUNT(*) FILTER (WHERE event = 'order_completed')::int AS orders_completed
    FROM funnel_events
    WHERE ${windowWhere(w)}
    GROUP BY 1`;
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

export function sourceSelect(w: DayWindow): SQL {
  return sql`
    SELECT ${localDay(w)} AS day, COALESCE(source, 'direct') AS source, COALESCE(campaign, '') AS campaign,
      COUNT(*)::int AS visits
    FROM funnel_events
    WHERE ${windowWhere(w)} AND event = 'visit'
    GROUP BY 1, 2, 3`;
}
