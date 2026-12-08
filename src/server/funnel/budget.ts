import { lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { funnelRateBuckets } from "./schema";

/**
 * The beacon's rate limits (G14, spec A5), in Postgres so they hold across
 * server instances. One row per key per minute; taking a unit is ONE atomic
 * upsert (`count = count + 1 … RETURNING count`), so two concurrent beacons can
 * never both slip under the limit. Keys never hold an address or a visitor id
 * in clear: they are the store id plus a per-day salted hash (`./keys`).
 */
export const VISITOR_EVENTS_PER_MINUTE = 60;
export const ADDRESS_EVENTS_PER_MINUTE = 300;
const WINDOW_MS = 60_000;

/** Takes one unit of `key`'s per-minute budget; false once it is spent. */
export async function takeFunnelBudget(key: string, limit: number, now = new Date()): Promise<boolean> {
  const windowStart = new Date(Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS);
  const [row] = await db.insert(funnelRateBuckets).values({ key, windowStart, count: 1 })
    .onConflictDoUpdate({
      target: [funnelRateBuckets.key, funnelRateBuckets.windowStart],
      set: { count: sql`${funnelRateBuckets.count} + 1` },
    })
    .returning({ count: funnelRateBuckets.count });
  return row.count <= limit;
}

/** Drops finished windows (run by the daily funnel job). */
export async function purgeFunnelBudgets(now = new Date()): Promise<void> {
  await db.delete(funnelRateBuckets).where(lt(funnelRateBuckets.windowStart, new Date(now.getTime() - 10 * WINDOW_MS)));
}
