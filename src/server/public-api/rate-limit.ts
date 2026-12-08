import { lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { apiRateBuckets, apiRateLimitWindows } from "./schema";

const WINDOW_MS = 60_000;
const RETAIN_MS = 60 * 60_000;
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;

export function configuredRateLimit(): number {
  const v = Number(process.env.PUBLIC_API_RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(v) && v > 0 ? v : DEFAULT_RATE_LIMIT_PER_MINUTE;
}

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: Date;
  retryAfterSeconds: number;
};

/**
 * One atomic upsert per request on (key, window start). The counter keeps
 * climbing past the limit (refused requests still count), which is what makes
 * a hammering client stay refused for the rest of the window.
 */
export async function consumeRateLimit(apiKeyId: string, limit: number, now = new Date()): Promise<RateLimitResult> {
  const windowStart = new Date(Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS);
  const resetAt = new Date(windowStart.getTime() + WINDOW_MS);
  const [row] = await db.insert(apiRateLimitWindows)
    .values({ apiKeyId, windowStart, requestCount: 1 })
    .onConflictDoUpdate({
      target: [apiRateLimitWindows.apiKeyId, apiRateLimitWindows.windowStart],
      set: { requestCount: sql`${apiRateLimitWindows.requestCount} + 1` },
    })
    .returning({ n: apiRateLimitWindows.requestCount });
  const used = row.n;
  return {
    allowed: used <= limit,
    limit,
    remaining: Math.max(0, limit - used),
    resetAt,
    retryAfterSeconds: Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)),
  };
}

/** Housekeeping for the worker tick: counters are useless after their minute. */
export async function sweepRateLimitWindows(now = new Date()): Promise<void> {
  await db.delete(apiRateLimitWindows).where(lt(apiRateLimitWindows.windowStart, new Date(now.getTime() - RETAIN_MS)));
  // Per-tenant and per-address windows too (the address buckets hold IPs: keep them no longer than needed).
  await db.delete(apiRateBuckets).where(lt(apiRateBuckets.windowStart, new Date(now.getTime() - RETAIN_MS)));
}
