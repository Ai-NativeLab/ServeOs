import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { funnelDayKeys } from "./schema";

/**
 * The funnel's rotating keys (G14, spec A2, A5). One random 32-byte key per UTC
 * day, created on first use and stored in `funnel_day_keys`, so every server
 * instance shares it without a deployment secret. Two uses:
 *
 *  - the VISITOR HASH: raw events store HMAC(day key, visitor id), never the
 *    id. The key is deleted two days later (`purgeOldDayKeys`), after which
 *    nobody — the platform included — can link a hash back to a visitor or
 *    to another day's hash.
 *  - the PAGE TOKEN: the server-rendered storefront issues a short-lived token
 *    bound to the store and the visitor cookie; a beacon is recorded only with
 *    a valid one, so a script cannot mint visits from fresh random visitor ids
 *    without fetching a page for each.
 */
export const PAGE_TOKEN_TTL_MS = 2 * 60 * 60_000;
const KEY_KEEP_DAYS = 2;

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/** The day's key, created on first use (one indexed read per call afterwards). */
export async function dayKey(day: string): Promise<Buffer> {
  const read = async () => (await db.select({ secret: funnelDayKeys.secret }).from(funnelDayKeys)
    .where(sql`${funnelDayKeys.day} = ${day}::date`).limit(1))[0];
  let row = await read();
  if (!row) {
    await db.insert(funnelDayKeys).values({ day, secret: randomBytes(32).toString("base64") }).onConflictDoNothing();
    row = await read();
  }
  return Buffer.from(row.secret, "base64");
}

/** HMAC of `value` under the day's key, for `purpose` (never the value itself). */
export async function dayHash(purpose: string, value: string, at: Date): Promise<string> {
  const key = await dayKey(utcDay(at));
  return createHmac("sha256", key).update(`${purpose}:${value}`).digest("base64url").slice(0, 32);
}

/** The per-day salted hash raw events store instead of the visitor id. */
export function visitorHash(visitorId: string, at: Date): Promise<string> {
  return dayHash("visitor", visitorId, at);
}

const tokenMac = (key: Buffer, body: string) => createHmac("sha256", key).update(`page-token:${body}`).digest("base64url");

/** A page token for this store and visitor: `<issued ms>.<mac>`. */
export async function issuePageToken(tenantId: string, visitorId: string, now = new Date()): Promise<string> {
  const issued = now.getTime();
  const key = await dayKey(utcDay(now));
  return `${issued.toString(36)}.${tokenMac(key, `${tenantId}:${visitorId}:${issued}`)}`;
}

export async function verifyPageToken(token: unknown, tenantId: string, visitorId: string, now = new Date()): Promise<boolean> {
  if (typeof token !== "string" || token.length > 80) return false;
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return false;
  const issued = parseInt(m[1], 36);
  if (!Number.isFinite(issued) || issued > now.getTime() + 60_000 || now.getTime() - issued > PAGE_TOKEN_TTL_MS) return false;
  const key = await dayKey(utcDay(new Date(issued)));
  const want = Buffer.from(tokenMac(key, `${tenantId}:${visitorId}:${issued}`));
  const got = Buffer.from(m[2]);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** Forget keys older than two days: yesterday's hashes become unlinkable. */
export async function purgeOldDayKeys(now = new Date()): Promise<number> {
  const edge = new Date(now.getTime() - KEY_KEEP_DAYS * 86_400_000);
  const rows = await db.delete(funnelDayKeys).where(lt(funnelDayKeys.day, utcDay(edge))).returning({ day: funnelDayKeys.day });
  return rows.length;
}
