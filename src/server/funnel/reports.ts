import { sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy/service";
import { dailySelect, productSelect, sourceSelect } from "./aggregate";

/**
 * Funnel reports (G14, spec A9). Days are LOCAL days in the store's time zone.
 * Closed days come from the daily rollups; days not yet rolled up (today, or
 * a day the job has not reached) are aggregated live from raw events with the
 * same queries the rollup uses (`./aggregate`). Orders, completion and money
 * come from the orders themselves — web orders only.
 */
export type FunnelRange = { from: string; to: string };

export const DEFAULT_RANGE_DAYS = 30;
export const MAX_RANGE_DAYS = 366;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function localToday(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const validDay = (v: unknown): v is string =>
  typeof v === "string" && ISO_DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && addDays(v, 0) === v;

/** The range a request asks for: defaults to the last 30 local days, never in
 *  the future, at most a year, `from` ≤ `to`. */
export function parseFunnelRange(raw: { from?: unknown; to?: unknown }, today: string): FunnelRange {
  let to = validDay(raw.to) && raw.to <= today ? raw.to : today;
  let from = validDay(raw.from) ? raw.from : addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  if (from > to) [from, to] = [to, from];
  if (from < addDays(to, -(MAX_RANGE_DAYS - 1))) from = addDays(to, -(MAX_RANGE_DAYS - 1));
  return { from, to };
}

export type FunnelDay = {
  day: string; visits: number; viewSessions: number; cartSessions: number; checkoutSessions: number; orderSessions: number;
  productViews: number; addToCarts: number; checkoutStarts: number; ordersPlaced: number; ordersCompleted: number;
};
export type FunnelProductRow = { productId: string; name: string; views: number; addToCarts: number; orders: number; units: number };
export type FunnelSourceRow = {
  source: string; campaign: string; visits: number; ordersPlaced: number; ordersCompleted: number;
  deliveredShare: number | null; netRevenue: number;
};
export type FunnelReport = {
  range: FunnelRange;
  currency: string;
  days: FunnelDay[];
  totals: Omit<FunnelDay, "day">;
  /** Sessions with an order ÷ visits; null with no visits. */
  conversionRate: number | null;
  orders: { placed: number; completed: number; deliveredShare: number | null; netRevenue: number };
  products: FunnelProductRow[];
  sources: FunnelSourceRow[];
};

const DAY_KEYS = ["visits", "viewSessions", "cartSessions", "checkoutSessions", "orderSessions", "productViews", "addToCarts", "checkoutStarts", "ordersPlaced", "ordersCompleted"] as const;
const emptyCounts = (): Omit<FunnelDay, "day"> => Object.fromEntries(DAY_KEYS.map((k) => [k, 0])) as Omit<FunnelDay, "day">;
const share = (n: number, d: number) => (d > 0 ? n / d : null);
const PRODUCT_LIMIT = 50;

type DailyRow = {
  day: string; visits: number; view_sessions: number; cart_sessions: number; checkout_sessions: number; order_sessions: number;
  product_views: number; add_to_carts: number; checkout_starts: number; orders_placed: number; orders_completed: number;
};

export async function getFunnelReport(tenantId: string, range: FunnelRange): Promise<FunnelReport> {
  const tenant = await getTenantById(tenantId);
  const tz = tenant?.timezone ?? "Africa/Cairo";
  const end = addDays(range.to, 1); // exclusive
  const fromTs = sql`(${range.from}::date::timestamp AT TIME ZONE ${tz})`;
  const endTs = sql`(${end}::date::timestamp AT TIME ZONE ${tz})`;

  return withTenant(tenantId, async (tx) => {
    const { rows: [state] } = await tx.execute<{ rolled: string | null }>(sql`
      SELECT (SELECT rolled_through::text FROM funnel_rollup_state WHERE tenant_id = ${tenantId}) AS rolled`);
    // Rolled days come from the rollups; the rest live.
    const liveFrom = state?.rolled && state.rolled >= range.from ? addDays(state.rolled, 1) : range.from;
    const rolledTo = liveFrom < end ? liveFrom : end; // exclusive end of the rolled part
    const live = { tenantId, tz, fromDay: liveFrom, toDay: end };
    const hasLive = liveFrom < end;

    const { rows: dailyRows } = await tx.execute<DailyRow>(sql`
      SELECT day::text AS day, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
        product_views, add_to_carts, checkout_starts, orders_placed, orders_completed
      FROM funnel_daily WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date
      ${hasLive ? sql`UNION ALL SELECT day::text, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
        product_views, add_to_carts, checkout_starts, orders_placed, orders_completed FROM (${dailySelect(live)}) l` : sql``}
      ORDER BY 1`);
    const days: FunnelDay[] = dailyRows.map((r) => ({
      day: r.day, visits: Number(r.visits), viewSessions: Number(r.view_sessions), cartSessions: Number(r.cart_sessions),
      checkoutSessions: Number(r.checkout_sessions), orderSessions: Number(r.order_sessions), productViews: Number(r.product_views),
      addToCarts: Number(r.add_to_carts), checkoutStarts: Number(r.checkout_starts), ordersPlaced: Number(r.orders_placed),
      ordersCompleted: Number(r.orders_completed),
    }));
    const totals = emptyCounts();
    for (const d of days) for (const k of DAY_KEYS) totals[k] += d[k];

    // Web orders placed in range: completion and money from the orders.
    const { rows: [o] } = await tx.execute<{ placed: string; completed: string; net: string | null }>(sql`
      SELECT COUNT(*) AS placed,
        COUNT(*) FILTER (WHERE o.status = 'completed') AS completed,
        SUM(o.total - o.vat_amount - o.delivery_fee - COALESCE(r.refunded, 0)) FILTER (WHERE o.status = 'completed') AS net
      FROM orders o
      LEFT JOIN (SELECT order_id, SUM(total_amount - vat_amount) AS refunded FROM refunds GROUP BY order_id) r ON r.order_id = o.id
      WHERE o.tenant_id = ${tenantId} AND o.channel = 'web' AND o.placed_at >= ${fromTs} AND o.placed_at < ${endTs}`);
    const placed = Number(o?.placed ?? 0);
    const completed = Number(o?.completed ?? 0);

    const { rows: productRows } = await tx.execute<{ product_id: string; name: string | null; views: string; add_to_carts: string; orders: string; units: string }>(sql`
      WITH ev AS (
        SELECT product_id, views, add_to_carts FROM funnel_product_daily
        WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date
        ${hasLive ? sql`UNION ALL SELECT product_id, views, add_to_carts FROM (${productSelect(live)}) l` : sql``}
      ), ev_sum AS (
        SELECT product_id, SUM(views) AS views, SUM(add_to_carts) AS add_to_carts FROM ev GROUP BY product_id
      ), ord AS (
        SELECT oi.product_id, COUNT(DISTINCT oi.order_id) AS orders, SUM(oi.quantity) AS units
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.tenant_id = ${tenantId} AND o.channel = 'web' AND o.status NOT IN ('cancelled', 'rejected')
          AND o.placed_at >= ${fromTs} AND o.placed_at < ${endTs}
        GROUP BY oi.product_id
      )
      SELECT COALESCE(e.product_id, d.product_id) AS product_id,
        COALESCE(p.name_en, '(deleted product)') AS name,
        COALESCE(e.views, 0) AS views, COALESCE(e.add_to_carts, 0) AS add_to_carts,
        COALESCE(d.orders, 0) AS orders, COALESCE(d.units, 0) AS units
      FROM ev_sum e FULL OUTER JOIN ord d ON d.product_id = e.product_id
      LEFT JOIN products p ON p.id = COALESCE(e.product_id, d.product_id)
      ORDER BY COALESCE(e.views, 0) DESC, COALESCE(d.orders, 0) DESC
      LIMIT ${PRODUCT_LIMIT}`);

    const { rows: sourceRows } = await tx.execute<{ source: string; campaign: string; visits: string; placed: string; completed: string; net: string | null }>(sql`
      WITH v AS (
        SELECT source, campaign, visits FROM funnel_source_daily
        WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date
        ${hasLive ? sql`UNION ALL SELECT source, campaign, visits FROM (${sourceSelect(live)}) l` : sql``}
      ), v_sum AS (
        SELECT source, campaign, SUM(visits) AS visits FROM v GROUP BY 1, 2
      ), ord AS (
        SELECT a.source, COALESCE(a.utm_campaign, '') AS campaign, COUNT(*) AS placed,
          COUNT(*) FILTER (WHERE o.status = 'completed') AS completed,
          SUM(o.total - o.vat_amount - o.delivery_fee - COALESCE(r.refunded, 0)) FILTER (WHERE o.status = 'completed') AS net
        FROM order_attribution a JOIN orders o ON o.id = a.order_id
        LEFT JOIN (SELECT order_id, SUM(total_amount - vat_amount) AS refunded FROM refunds GROUP BY order_id) r ON r.order_id = o.id
        WHERE o.tenant_id = ${tenantId} AND o.channel = 'web' AND o.placed_at >= ${fromTs} AND o.placed_at < ${endTs}
        GROUP BY 1, 2
      )
      SELECT COALESCE(v.source, d.source) AS source, COALESCE(v.campaign, d.campaign) AS campaign,
        COALESCE(v.visits, 0) AS visits, COALESCE(d.placed, 0) AS placed, COALESCE(d.completed, 0) AS completed, d.net
      FROM v_sum v FULL OUTER JOIN ord d ON d.source = v.source AND d.campaign = v.campaign
      ORDER BY COALESCE(d.net, 0) DESC, COALESCE(d.completed, 0) DESC, COALESCE(v.visits, 0) DESC`);

    const round2 = (n: number) => Math.round(n * 100) / 100;
    return {
      range,
      currency: tenant?.currency ?? "EGP",
      days,
      totals,
      conversionRate: share(totals.orderSessions, totals.visits),
      orders: { placed, completed, deliveredShare: share(completed, placed), netRevenue: round2(Number(o?.net ?? 0)) },
      products: productRows.map((r) => ({
        productId: r.product_id, name: r.name ?? "", views: Number(r.views), addToCarts: Number(r.add_to_carts),
        orders: Number(r.orders), units: Number(r.units),
      })),
      sources: sourceRows.map((r) => ({
        source: r.source, campaign: r.campaign, visits: Number(r.visits), ordersPlaced: Number(r.placed),
        ordersCompleted: Number(r.completed), deliveredShare: share(Number(r.completed), Number(r.placed)),
        netRevenue: round2(Number(r.net ?? 0)),
      })),
    };
  });
}
