import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The checkout session token (G5, #228 review). Issued with each server-rendered
 * checkout page and required by every missed-order capture: it binds a capture
 * to ONE store and ONE checkout session that this server started, so
 *
 *  - a script cannot capture into a store without first loading that store's
 *    checkout page (and each page load is one session, rate-limited per address);
 *  - the session id is the server's, never the client's choice, so one
 *    session can never write into another session's record (spec §2).
 *
 * Format: `<sessionId>.<issuedAtMs>.<hmac>`; HMAC-SHA256 over
 * `checkout:v1:<tenantId>:<sessionId>:<issuedAtMs>`. Valid for 12 hours.
 *
 * Key: `CHECKOUT_TOKEN_SECRET`; else a key derived from `SUPABASE_JWT_SECRET`
 * (domain-separated, so the two never sign the same thing); else, outside
 * production only, a fixed development key. In production with neither set,
 * no token is issued and every capture is refused — the switch is the config,
 * like Realtime's.
 */
export const CHECKOUT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const DEV_KEY = "serveos-dev-only-checkout-token-key";

function signingKey(): string | null {
  const own = process.env.CHECKOUT_TOKEN_SECRET;
  if (own) return own;
  const shared = process.env.SUPABASE_JWT_SECRET;
  if (shared) return createHmac("sha256", shared).update("serveos:checkout-token:v1").digest("base64url");
  return process.env.NODE_ENV === "production" ? null : DEV_KEY;
}

function sign(key: string, tenantId: string, sessionId: string, issuedAt: number): string {
  return createHmac("sha256", key).update(`checkout:v1:${tenantId}:${sessionId}:${issuedAt}`).digest("base64url");
}

/** Whether this deployment can sign checkout tokens at all. */
export function canIssueCheckoutTokens(): boolean {
  return signingKey() !== null;
}

/** A fresh session token for one checkout page of one store; null when no key is configured. */
export function issueCheckoutToken(tenantId: string, now = new Date()): string | null {
  const key = signingKey();
  if (!key) return null;
  const sessionId = randomBytes(16).toString("base64url");
  const issuedAt = now.getTime();
  return `${sessionId}.${issuedAt}.${sign(key, tenantId, sessionId, issuedAt)}`;
}

/** The session id a token carries, when it is this store's, genuine and current; else null. */
export function verifyCheckoutToken(tenantId: string, token: unknown, now = new Date()): { sessionId: string; issuedAt: number } | null {
  if (typeof token !== "string" || token.length > 200) return null;
  const key = signingKey();
  if (!key) return null;
  const [sessionId, issued, mac, extra] = token.split(".");
  if (!sessionId || !issued || !mac || extra !== undefined || !/^[A-Za-z0-9_-]{16,64}$/.test(sessionId) || !/^\d{1,15}$/.test(issued)) return null;
  const issuedAt = Number(issued);
  const age = now.getTime() - issuedAt;
  if (age < -60_000 || age > CHECKOUT_TOKEN_TTL_MS) return null;
  const expected = Buffer.from(sign(key, tenantId, sessionId, issuedAt));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  // The issue time also serves the bot check's time-on-page floor (G6, #236).
  return { sessionId, issuedAt };
}
