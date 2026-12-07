import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { dailySelect, productSelect, sourceSelect } from "./aggregate";

/**
 * Daily rollup and retention for the funnel (G14, spec A8). DEFAULT for the
 * owner to confirm: raw events are kept RAW_EVENT_RETENTION_DAYS, then only
 * the per-day aggregates remain.
 *
 * Store by store (FORCE RLS): every CLOSED day (before today in the store's
 * time zone) not yet rolled up is aggregated into `funnel_daily`,
 * `funnel_product_daily` and `funnel_source_daily` (upserts — re-running a
 * day rewrites it), `funnel_rollup_state` moves forward, and then raw events
 * older than the retention period are deleted — only from days already rolled
 * up. One `funnel.data_purged` event per store when something was deleted.
 */
export const RAW_EVENT_RETENTION_DAYS = 90;

export type FunnelMaintenanceResult = { storesRolled: number; eventsDeleted: number };

export async function rollUpAndPurgeFunnel(now: Date = new Date()): Promise<FunnelMaintenanceResult> {
  const total: FunnelMaintenanceResult = { storesRolled: 0, eventsDeleted: 0 };
  const stores = await db.select({ id: tenants.id, tz: tenants.timezone }).from(tenants);
  for (const store of stores) {
    const r = await maintainStore(store.id, store.tz, now);
    if (r.rolled) total.storesRolled += 1;
    total.eventsDeleted += r.deleted;
  }
  return total;
}

async function maintainStore(tenantId: string, tz: string, now: Date): Promise<{ rolled: boolean; deleted: number }> {
  return withTenant(tenantId, async (tx) => {
    // Today in the store's zone; the first day to roll is the day after the
    // last rolled one, or the store's first event day.
    const { rows: [bounds] } = await tx.execute<{ today: string; from_day: string | null }>(sql`
      SELECT (${now}::timestamptz AT TIME ZONE ${tz})::date::text AS today,
        COALESCE(
          (SELECT (rolled_through + 1)::text FROM funnel_rollup_state WHERE tenant_id = ${tenantId}),
          (SELECT MIN((occurred_at AT TIME ZONE ${tz})::date)::text FROM funnel_events WHERE tenant_id = ${tenantId})
        ) AS from_day`);
    let rolled = false;
    if (bounds.from_day && bounds.from_day < bounds.today) {
      const w = { tenantId, tz, fromDay: bounds.from_day, toDay: bounds.today };
      await tx.execute(sql`
        INSERT INTO funnel_daily (tenant_id, day, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
          product_views, add_to_carts, checkout_starts, orders_placed, orders_completed)
        SELECT ${tenantId}, day, visits, view_sessions, cart_sessions, checkout_sessions, order_sessions,
          product_views, add_to_carts, checkout_starts, orders_placed, orders_completed
        FROM (${dailySelect(w)}) d
        ON CONFLICT (tenant_id, day) DO UPDATE SET visits = EXCLUDED.visits, view_sessions = EXCLUDED.view_sessions,
          cart_sessions = EXCLUDED.cart_sessions, checkout_sessions = EXCLUDED.checkout_sessions,
          order_sessions = EXCLUDED.order_sessions, product_views = EXCLUDED.product_views,
          add_to_carts = EXCLUDED.add_to_carts, checkout_starts = EXCLUDED.checkout_starts,
          orders_placed = EXCLUDED.orders_placed, orders_completed = EXCLUDED.orders_completed`);
      await tx.execute(sql`
        INSERT INTO funnel_product_daily (tenant_id, day, product_id, views, add_to_carts)
        SELECT ${tenantId}, day, product_id, views, add_to_carts FROM (${productSelect(w)}) p
        ON CONFLICT (tenant_id, day, product_id) DO UPDATE SET views = EXCLUDED.views, add_to_carts = EXCLUDED.add_to_carts`);
      await tx.execute(sql`
        INSERT INTO funnel_source_daily (tenant_id, day, source, campaign, visits)
        SELECT ${tenantId}, day, source, campaign, visits FROM (${sourceSelect(w)}) s
        ON CONFLICT (tenant_id, day, source, campaign) DO UPDATE SET visits = EXCLUDED.visits`);
      await tx.execute(sql`
        INSERT INTO funnel_rollup_state (tenant_id, rolled_through) VALUES (${tenantId}, ${bounds.today}::date - 1)
        ON CONFLICT (tenant_id) DO UPDATE SET rolled_through = EXCLUDED.rolled_through`);
      rolled = true;
    }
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
