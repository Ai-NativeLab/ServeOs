import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { apiRateBuckets } from "./schema";
import { PublicApiError } from "./errors";
import { configuredRateLimit, type RateLimitResult } from "./rate-limit";

const WINDOW_MS = 60_000;

/**
 * Request bodies are small JSON documents (the largest, a product, is a few
 * KB). Anything past this is refused before it is buffered.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/** All of one business's keys together. Default: twice one key's limit, so extra keys cannot multiply it. */
export function configuredTenantRateLimit(): number {
  const v = Number(process.env.PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(v) && v > 0 ? v : 2 * configuredRateLimit();
}

/** Requests per address per minute that present a well-formed key that does not resolve. */
export function configuredUnauthLimit(): number {
  const v = Number(process.env.PUBLIC_API_UNAUTH_LIMIT_PER_MINUTE);
  return Number.isInteger(v) && v > 0 ? v : 30;
}

function windowOf(now: Date) {
  const windowStart = new Date(Math.floor(now.getTime() / WINDOW_MS) * WINDOW_MS);
  const resetAt = new Date(windowStart.getTime() + WINDOW_MS);
  return { windowStart, resetAt, retryAfterSeconds: Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)) };
}

/** One atomic upsert on (bucket, window), like the per-key limiter. */
export async function consumeBucket(bucket: string, limit: number, now = new Date()): Promise<RateLimitResult> {
  const w = windowOf(now);
  const [row] = await db.insert(apiRateBuckets)
    .values({ bucket, windowStart: w.windowStart, requestCount: 1 })
    .onConflictDoUpdate({
      target: [apiRateBuckets.bucket, apiRateBuckets.windowStart],
      set: { requestCount: sql`${apiRateBuckets.requestCount} + 1` },
    })
    .returning({ n: apiRateBuckets.requestCount });
  return { allowed: row.n <= limit, limit, remaining: Math.max(0, limit - row.n), resetAt: w.resetAt, retryAfterSeconds: w.retryAfterSeconds };
}

/** The bucket's count this window, without counting this request. */
export async function peekBucket(bucket: string, limit: number, now = new Date()): Promise<RateLimitResult> {
  const w = windowOf(now);
  const [row] = await db.select({ n: apiRateBuckets.requestCount }).from(apiRateBuckets)
    .where(and(eq(apiRateBuckets.bucket, bucket), eq(apiRateBuckets.windowStart, w.windowStart))).limit(1);
  const n = row?.n ?? 0;
  return { allowed: n < limit, limit, remaining: Math.max(0, limit - n), resetAt: w.resetAt, retryAfterSeconds: w.retryAfterSeconds };
}

/** First hop of X-Forwarded-For (set by the platform's edge), else X-Real-IP. */
export function clientAddress(h: Headers): string {
  const xff = h.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]!.trim() || "unknown";
  return h.get("x-real-ip")?.trim() || "unknown";
}

const tooLarge = () => new PublicApiError(413, "payload_too_large", `The request body is larger than ${MAX_BODY_BYTES / 1024} KB.`);

/**
 * Reads the body as text, refusing past MAX_BODY_BYTES: a declared
 * Content-Length over the cap is refused before reading anything, and an
 * undeclared (streamed) body is cut off as soon as it passes the cap.
 */
export async function readCappedBody(req: Request): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
