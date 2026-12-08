import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { raisePlatformAlert } from "@/server/platform/alerts";
import { tenants } from "@/server/tenancy/schema";
import { dailySelect, orderDayRows, productSelect, sourceSelect, type DayWindow } from "./aggregate";
import { purgeOldDayKeys } from "./keys";
import { purgeFunnelBudgets } from "./budget";
import { funnelRollupState } from "./schema";

/**
 * Daily rollup and retention for the funnel (G14, spec A8). DEFAULT for the
 * owner to confirm: raw events are kept RAW_EVENT_RETENTION_DAYS, then only
 * the per-day aggregates remain.
 *
 * Store by store (FORCE RLS), EACH IN ITS OWN ERROR HANDLING: a store whose
 * rollup fails is recorded (`funnel_rollup_state.failures`, `last_error`) and
 * the job carries on with the next; a store that fails on consecutive runs
 * raises ONE platform alert per day.
 *
 * Per store:
 *  - every closed day (before today in the store's time zone) not yet rolled
 *    up, AND the last LATE_WINDOW_DAYS closed days again, are aggregated into
 *    `funnel_daily`, `funnel_product_daily` and `funnel_source_daily` (upserts —
 *    re-running a day rewrites it), so an event that lands just after midnight
 *    for the day before, or a session that runs past midnight, is counted;
 *  - `funnel_order_daily` is rewritten for the new days and for every past
 *    placement day with an order updated or a refund issued since the last
 *    run, so completion and refunds are reflected without re-aggregating
 *    refunds in every report;
 *  - raw events older than the retention period are deleted — only from days
 *    already rolled up — with one `funnel.data_purged` audit event.
 */
export const RAW_EVENT_RETENTION_DAYS = 90;
/** Closed days recomputed on every run (late events, sessions past midnight). */
export const LATE_WINDOW_DAYS = 2;
const ALERT_EVERY_MS = 24 * 60 * 60_000;

export type FunnelMaintenanceResult = { storesRolled: number; storesFailed: number; eventsDeleted: number };

export async function rollUpAndPurgeFunnel(now: Date = new Date()): Promise<FunnelMaintenanceResult> {
  const total: FunnelMaintenanceResult = { storesRolled: 0, storesFailed: 0, eventsDeleted: 0 };
  const stores = await db.select({ id: tenants.id, tz: tenants.timezone }).from(tenants);
  for (const store of stores) {
    try {
      const r = await maintainStore(store.id, store.tz, now);
      if (r.rolled) total.storesRolled += 1;
      total.eventsDeleted += r.deleted;
    } catch (error) {
      total.storesFailed += 1;
      await recordStoreFailure(store.id, error, now);
    }
  }
  // Platform-wide housekeeping: yesterday's visitor hashes become unlinkable
  // once their day key goes; finished rate windows are dropped.
  await purgeOldDayKeys(now);
  await purgeFunnelBudgets(now);
  return total;
}

const errorName = (error: unknown) => (error instanceof Error ? `${error.name}${"code" in error && typeof error.code === "string" ? ` ${error.code}` : ""}` : "unknown").slice(0, 80);

/** Records a store's failed run; on a repeated failure, alerts the platform at most once a day. */
async function recordStoreFailure(tenantId: string, error: unknown, now: Date): Promise<void> {
  const name = errorName(error);
  console.error("funnel rollup failed for a store", { tenantId, error: name });
  try {
    const state = await withTenant(tenantId, async (tx) => {
      const [row] = await tx.insert(funnelRollupState)
        .values({ tenantId, failures: 1, failingSince: now, lastError: name })
        .onConflictDoUpdate({
          target: funnelRollupState.tenantId,
          set: {
            failures: sql`${funnelRollupState.failures} + 1`,
            failingSince: sql`COALESCE(${funnelRollupState.failingSince}, ${now})`,
            lastError: name,
          },
        })
        .returning();
      return row;
    });
    const repeated = state.failures >= 2;
    const quiet = state.alertedAt && now.getTime() - state.alertedAt.getTime() < ALERT_EVERY_MS;
    if (repeated && !quiet) {
      await raisePlatformAlert({
        key: "funnel_rollup_failed", cause: `tenant:${tenantId}`, tenantId,
        metadata: { failures: state.failures, failingSince: state.failingSince?.toISOString() ?? null, error: name }, now,
      });
      await withTenant(tenantId, (tx) => tx.update(funnelRollupState).set({ alertedAt: now }).where(eq(funnelRollupState.tenantId, tenantId)));
    }
  } catch (bookkeeping) {
    console.error("funnel rollup failure could not be recorded", { tenantId, error: errorName(bookkeeping) });
  }
}

async function maintainStore(tenantId: string, tz: string, now: Date): Promise<{ rolled: boolean; deleted: number }> {
  return withTenant(tenantId, async (tx) => {
    const { rows: [bounds] } = await tx.execute<{ today: string; rolled: string | null; first_day: string | null; checked: string | null; db_now: string }>(sql`
      SELECT (${now}::timestamptz AT TIME ZONE ${tz})::date::text AS today,
        (SELECT rolled_through::text FROM funnel_rollup_state WHERE tenant_id = ${tenantId}) AS rolled,
        (SELECT orders_checked_at::text FROM funnel_rollup_state WHERE tenant_id = ${tenantId}) AS checked,
        (SELECT MIN((occurred_at AT TIME ZONE ${tz})::date)::text FROM funnel_events WHERE tenant_id = ${tenantId}) AS first_day,
        now()::text AS db_now`);
    // Re-roll the last LATE_WINDOW_DAYS closed days; start at the first event otherwise.
    const { rows: [range] } = await tx.execute<{ from_day: string | null }>(sql`
      SELECT CASE
        WHEN ${bounds.rolled}::date IS NOT NULL THEN LEAST(${bounds.rolled}::date + 1, ${bounds.today}::date - ${LATE_WINDOW_DAYS}::int)::text
        ELSE ${bounds.first_day}::date::text END AS from_day`);
    const fromDay = range.from_day;
    let rolled = false;
    if (fromDay && fromDay < bounds.today) {
      const w: DayWindow = { tenantId, tz, fromDay, toDay: bounds.today };
      await rollEvents(tx, w);
      rolled = true;
    }
    await rollOrders(tx, tenantId, tz, bounds.today, fromDay, bounds.checked);
    await tx.insert(funnelRollupState)
      .values({ tenantId, rolledThrough: rolled ? sql`${bounds.today}::date - 1` : (bounds.rolled ?? null), ordersCheckedAt: new Date(bounds.db_now), failures: 0 })
      .onConflictDoUpdate({
        target: funnelRollupState.tenantId,
        set: {
          ...(rolled ? { rolledThrough: sql`${bounds.today}::date - 1` } : {}),
          ordersCheckedAt: new Date(bounds.db_now), failures: 0, failingSince: null, lastError: null,
        },
      });

    const cutoff = new Date(now.getTime() - RAW_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { rows: deleted } = await tx.execute<{ id: string }>(sql`
      DELETE FROM funnel_events
      WHERE tenant_id = ${tenantId} AND occurred_at < ${cutoff}
        AND (occurred_at AT TIME ZONE ${tz})::date <= (SELECT rolled_through FROM funnel_rollup_state WHERE tenant_id = ${tenantId})
      RETURNING id`);
    if (deleted.length > 0) {
      await recordAuditEvent({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() }, {
        action: "funnel.data_purged", entityType: "settings", entityId: "funnel",
        summary: `Deleted ${deleted.length} funnel events older than ${RAW_EVENT_RETENTION_DAYS} days (daily totals kept)`,
        metadata: { eventsDeleted: deleted.length },
        actorType: "system",
      }, tx);
    }
    return { rolled, deleted: deleted.length };
  });
}

async function rollEvents(tx: Tx, w: DayWindow): Promise<void> {
  const { tenantId } = w;
  // Days in the window are rewritten whole: a day whose events all went (or
  // a product or source that no longer appears) must not keep a stale row.
  await tx.execute(sql`DELETE FROM funnel_daily WHERE tenant_id = ${tenantId} AND day >= ${w.fromDay}::date AND day < ${w.toDay}::date`);
  await tx.execute(sql`DELETE FROM funnel_product_daily WHERE tenant_id = ${tenantId} AND day >= ${w.fromDay}::date AND day < ${w.toDay}::date`);
  await tx.execute(sql`DELETE FROM funnel_source_daily WHERE tenant_id = ${tenantId} AND day >= ${w.fromDay}::date AND day < ${w.toDay}::date`);
  await tx.execute(sql`
    INSERT INTO funnel_daily (tenant_id, day, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
      product_views, add_to_carts, checkout_starts)
    SELECT ${tenantId}, day, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
      product_views, add_to_carts, checkout_starts
    FROM (${dailySelect(w)}) d`);
  await tx.execute(sql`
    INSERT INTO funnel_product_daily (tenant_id, day, product_id, views, add_to_carts)
    SELECT ${tenantId}, day, product_id, views, add_to_carts FROM (${productSelect(w)}) p`);
  await tx.execute(sql`
    INSERT INTO funnel_source_daily (tenant_id, day, source, campaign, visits)
    SELECT ${tenantId}, day, source, campaign, visits FROM (${sourceSelect(w)}) s`);
}

/** Rewrites the order rollup for new closed days and for days whose orders or refunds changed. */
async function rollOrders(tx: Tx, tenantId: string, tz: string, today: string, fromDay: string | null, checked: string | null): Promise<void> {
  const { rows } = await tx.execute<{ day: string }>(sql`
    SELECT DISTINCT (o.placed_at AT TIME ZONE ${tz})::date::text AS day
    FROM orders o
    WHERE o.tenant_id = ${tenantId} AND o.channel = 'web' AND (o.placed_at AT TIME ZONE ${tz})::date < ${today}::date
      AND (
        ${fromDay}::date IS NOT NULL AND (o.placed_at AT TIME ZONE ${tz})::date >= ${fromDay}::date
        OR ${checked}::timestamptz IS NULL
        OR o.updated_at > ${checked}::timestamptz
        OR EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = o.id AND r.created_at > ${checked}::timestamptz)
      )`);
  const days = rows.map((r) => r.day);
  if (days.length === 0) return;
  const w: DayWindow = { tenantId, tz, fromDay: days[0], toDay: today };
  const fresh = await orderDayRows(tx, w, days);
  await tx.execute(sql`DELETE FROM funnel_order_daily WHERE tenant_id = ${tenantId} AND day = ANY(${`{${days.join(",")}}`}::date[])`);
  for (const r of fresh) {
    await tx.execute(sql`
      INSERT INTO funnel_order_daily (tenant_id, day, source, campaign, orders_placed, orders_completed, net_revenue)
      VALUES (${tenantId}, ${r.day}::date, ${r.source}, ${r.campaign}, ${r.ordersPlaced}, ${r.ordersCompleted}, ${r.netRevenue.toFixed(2)})`);
  }
}
