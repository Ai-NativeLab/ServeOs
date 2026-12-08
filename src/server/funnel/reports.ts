import { sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantById } from "@/server/tenancy/service";
import { dailySelect, orderDayRows, productSelect, sourceSelect, type OrderDayRow } from "./aggregate";

/**
 * Funnel reports (G14, spec A9). Days are LOCAL days in the store's time zone.
 * Closed days come from the daily rollups; days not yet rolled up (today, or
 * a day the job has not reached) are aggregated live with the same queries the
 * rollup uses (`./aggregate`), so the two agree. Orders, completion and net
 * revenue come from the order rollup (`funnel_order_daily`, refunds already
 * in it), by placement day — the same definition per day and in the KPIs.
 */
export type FunnelRange = { from: string; to: string };

export const DEFAULT_RANGE_DAYS = 30;
export const MAX_RANGE_DAYS = 366;
/** Sources and campaigns per page of the source report. */
export const SOURCE_PAGE_SIZE = 25;
/** A source / campaign with no orders and fewer visits than this is shown as "other". */
export const SOURCE_MIN_VISITS = 5;
export const OTHER_SOURCE = "other";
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

/** The source report page a request asks for (0-based), never negative or absurd. */
export function parseSourcePage(raw: unknown): number {
  const n = typeof raw === "string" && /^\d{1,4}$/.test(raw) ? Number(raw) : 1;
  return Math.max(0, n - 1);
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
  /** Visited sessions with an order ÷ visits; null with no visits. */
  conversionRate: number | null;
  /** Web orders PLACED in the range; completed = those of them now completed. */
  orders: { placed: number; completed: number; deliveredShare: number | null; netRevenue: number };
  products: FunnelProductRow[];
  sources: FunnelSourceRow[];
  sourcePage: { page: number; pageSize: number; total: number };
};

const DAY_KEYS = ["visits", "viewSessions", "cartSessions", "checkoutSessions", "orderSessions", "productViews", "addToCarts", "checkoutStarts", "ordersPlaced", "ordersCompleted"] as const;
const emptyCounts = (): Omit<FunnelDay, "day"> => Object.fromEntries(DAY_KEYS.map((k) => [k, 0])) as Omit<FunnelDay, "day">;
const share = (n: number, d: number) => (d > 0 ? n / d : null);
const PRODUCT_LIMIT = 50;

type DailyRow = {
  day: string; visits: number; view_sessions: number; cart_sessions: number; checkout_sessions: number; order_sessions: number;
  product_views: number; add_to_carts: number; checkout_starts: number;
};

export async function getFunnelReport(tenantId: string, range: FunnelRange, opts: { sourcePage?: number } = {}): Promise<FunnelReport> {
  const tenant = await getTenantById(tenantId);
  const tz = tenant?.timezone ?? "Africa/Cairo";
  const end = addDays(range.to, 1); // exclusive
  const fromTs = sql`(${range.from}::date::timestamp AT TIME ZONE ${tz})`;
  const endTs = sql`(${end}::date::timestamp AT TIME ZONE ${tz})`;
  const page = Math.max(0, Math.floor(opts.sourcePage ?? 0));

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
        product_views, add_to_carts, checkout_starts
      FROM funnel_daily WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date
      ${hasLive ? sql`UNION ALL SELECT day::text, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
        product_views, add_to_carts, checkout_starts FROM (${dailySelect(live)}) l` : sql``}`);

    // Orders by placement day: rolled days from the order rollup, the rest live.
    const { rows: rolledOrders } = await tx.execute<{ day: string; source: string; campaign: string; placed: number; completed: number; net: string }>(sql`
      SELECT day::text AS day, source, campaign, orders_placed AS placed, orders_completed AS completed, net_revenue::text AS net
      FROM funnel_order_daily WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date`);
    const orderRows: OrderDayRow[] = [
      ...rolledOrders.map((r) => ({ day: r.day, source: r.source, campaign: r.campaign, ordersPlaced: Number(r.placed), ordersCompleted: Number(r.completed), netRevenue: Number(r.net) })),
      ...(hasLive ? await orderDayRows(tx, live) : []),
    ];

    const byDay = new Map<string, FunnelDay>();
    const dayRow = (day: string) => {
      let d = byDay.get(day);
      if (!d) byDay.set(day, (d = { day, ...emptyCounts() }));
      return d;
    };
    for (const r of dailyRows) {
      Object.assign(dayRow(r.day), {
        visits: Number(r.visits), viewSessions: Number(r.view_sessions), cartSessions: Number(r.cart_sessions),
        checkoutSessions: Number(r.checkout_sessions), orderSessions: Number(r.order_sessions), productViews: Number(r.product_views),
        addToCarts: Number(r.add_to_carts), checkoutStarts: Number(r.checkout_starts),
      });
    }
    let netCents = 0;
    for (const o of orderRows) {
      const d = dayRow(o.day);
      d.ordersPlaced += o.ordersPlaced;
      d.ordersCompleted += o.ordersCompleted;
      netCents += Math.round(o.netRevenue * 100);
    }
    const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    const totals = emptyCounts();
    for (const d of days) for (const k of DAY_KEYS) totals[k] += d[k];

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

    // Sources: visits from the source rollup (and live), orders from the order
    // rows above. A source / campaign with no orders and fewer than
    // SOURCE_MIN_VISITS visits is folded into "other", so a flood of made-up
    // labels is one line; the rest is paginated.
    const orderJson = JSON.stringify(orderRows.map((o) => ({ source: o.source, campaign: o.campaign, placed: o.ordersPlaced, completed: o.ordersCompleted, cents: Math.round(o.netRevenue * 100) })));
    const { rows: sourceRows } = await tx.execute<{ source: string; campaign: string; visits: string; placed: string; completed: string; cents: string; total: string }>(sql`
      WITH v AS (
        SELECT source, campaign, visits FROM funnel_source_daily
        WHERE tenant_id = ${tenantId} AND day >= ${range.from}::date AND day < ${rolledTo}::date
        ${hasLive ? sql`UNION ALL SELECT source, campaign, visits FROM (${sourceSelect(live)}) l` : sql``}
      ), o AS (
        SELECT * FROM jsonb_to_recordset(${orderJson}::jsonb) AS x(source text, campaign text, placed int, completed int, cents bigint)
      ), j AS (
        SELECT source, campaign, SUM(visits) AS visits, SUM(placed) AS placed, SUM(completed) AS completed, SUM(cents) AS cents
        FROM (
          SELECT source, campaign, visits, 0 AS placed, 0 AS completed, 0::bigint AS cents FROM v
          UNION ALL SELECT source, campaign, 0, placed, completed, cents FROM o
        ) u GROUP BY 1, 2
      ), g AS (
        SELECT CASE WHEN placed = 0 AND visits < ${SOURCE_MIN_VISITS} THEN ${OTHER_SOURCE} ELSE source END AS source,
          CASE WHEN placed = 0 AND visits < ${SOURCE_MIN_VISITS} THEN '' ELSE campaign END AS campaign,
          visits, placed, completed, cents
        FROM j
      )
      SELECT source, campaign, SUM(visits) AS visits, SUM(placed) AS placed, SUM(completed) AS completed, SUM(cents) AS cents,
        COUNT(*) OVER () AS total
      FROM g GROUP BY 1, 2
      ORDER BY SUM(cents) DESC, SUM(completed) DESC, SUM(visits) DESC, 1, 2
      LIMIT ${SOURCE_PAGE_SIZE} OFFSET ${page * SOURCE_PAGE_SIZE}`);

    const placed = totals.ordersPlaced;
    const completed = totals.ordersCompleted;
    return {
      range,
      currency: tenant?.currency ?? "EGP",
      days,
      totals,
      conversionRate: share(totals.orderSessions, totals.visits),
      orders: { placed, completed, deliveredShare: share(completed, placed), netRevenue: netCents / 100 },
      products: productRows.map((r) => ({
        productId: r.product_id, name: r.name ?? "", views: Number(r.views), addToCarts: Number(r.add_to_carts),
        orders: Number(r.orders), units: Number(r.units),
      })),
      sources: sourceRows.map((r) => ({
        source: r.source, campaign: r.campaign, visits: Number(r.visits), ordersPlaced: Number(r.placed),
        ordersCompleted: Number(r.completed), deliveredShare: share(Number(r.completed), Number(r.placed)),
        netRevenue: Number(r.cents) / 100,
      })),
      sourcePage: { page, pageSize: SOURCE_PAGE_SIZE, total: Number(sourceRows[0]?.total ?? 0) },
    };
  });
}
