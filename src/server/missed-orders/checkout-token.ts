import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The checkout session token (G5, #228 review; G6, #236 review). Issued with
 * each server-rendered checkout page and required by every missed-order
 * capture and by the order protection's bot check and phone code: it binds a
 * request to ONE store and ONE checkout session that this server started, so
 *
 *  - a script cannot capture into a store without first loading that store's
 *    checkout page (and each page load is one session);
 *  - the session id is the server's, never the client's choice, so one
 *    session can never write into another session's record (spec §2).
 *
 * Bound to the browser (G6 review fix): the token carries a hash of the
 * first-party `serveos_checkout` cookie set with the checkout page, and is
 * refused with any other cookie or none — a token copied to another client
 * is worth nothing there. It lives two hours; while the page stays open the
 * checkout silently refreshes it (`refreshCheckoutToken`), which keeps the
 * session and the time it started (the bot check's time floor) under a NEW
 * token id. Each token id may be used for only a few order submissions
 * (`claimCheckoutTokenUse` in `@/server/risk`).
 *
 * Format: `<sessionId>.<tokenId>.<startedAtMs>.<issuedAtMs>.<cookieHash>.<hmac>`;
 * HMAC-SHA256 over every other field, the tenant, and a version tag.
 *
 * Key: `CHECKOUT_TOKEN_SECRET`; else a key derived from `SUPABASE_JWT_SECRET`
 * (domain-separated, so the two never sign the same thing); else, outside
 * production only, a fixed development key. In production with neither set,
 * no token is issued and every capture is refused — the switch is the config,
 * like Realtime's.
 */
export const CHECKOUT_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
/** A token younger than this is handed back unchanged by a refresh. */
export const CHECKOUT_TOKEN_REFRESH_AFTER_MS = 20 * 60 * 1000;
/** The longest one checkout session lives, refreshes included. */
export const CHECKOUT_SESSION_MAX_MS = 12 * 60 * 60 * 1000;
/** The first-party cookie the token is bound to. Set with the checkout page (proxy). */
export const CHECKOUT_COOKIE = "serveos_checkout";
export const CHECKOUT_COOKIE_MAX_AGE_S = 24 * 60 * 60;
const DEV_KEY = "serveos-dev-only-checkout-token-key";
const ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MS_RE = /^\d{1,15}$/;

/** Where the signing key comes from — the settings page says when it is not a real secret. */
export type CheckoutTokenKeySource = "own" | "derived" | "development" | "none";

export function checkoutTokenKeySource(): CheckoutTokenKeySource {
  if (process.env.CHECKOUT_TOKEN_SECRET) return "own";
  if (process.env.SUPABASE_JWT_SECRET) return "derived";
  return process.env.NODE_ENV === "production" ? "none" : "development";
}

function signingKey(): string | null {
  const own = process.env.CHECKOUT_TOKEN_SECRET;
  if (own) return own;
  const shared = process.env.SUPABASE_JWT_SECRET;
  if (shared) return createHmac("sha256", shared).update("serveos:checkout-token:v1").digest("base64url");
  return process.env.NODE_ENV === "production" ? null : DEV_KEY;
}

type Claims = { sessionId: string; tokenId: string; startedAt: number; issuedAt: number; cookieHash: string };

function cookieHash(cookie: string): string {
  return createHash("sha256").update(cookie).digest("base64url").slice(0, 22);
}

function sign(key: string, tenantId: string, c: Claims): string {
  return createHmac("sha256", key)
    .update(`checkout:v2:${tenantId}:${c.sessionId}:${c.tokenId}:${c.startedAt}:${c.issuedAt}:${c.cookieHash}`)
    .digest("base64url");
}

const randomId = () => randomBytes(16).toString("base64url");
const usableCookie = (cookie: unknown): cookie is string => typeof cookie === "string" && cookie.length >= 16 && cookie.length <= 200;

function encode(key: string, tenantId: string, c: Claims): string {
  return `${c.sessionId}.${c.tokenId}.${c.startedAt}.${c.issuedAt}.${c.cookieHash}.${sign(key, tenantId, c)}`;
}

/** Whether this deployment can sign checkout tokens at all. */
export function canIssueCheckoutTokens(): boolean {
  return signingKey() !== null;
}

/** A new value for the browser's checkout cookie. */
export function newCheckoutCookieValue(): string {
  return randomBytes(24).toString("base64url");
}

/** A fresh session token for one checkout page of one store, bound to this browser's cookie; null without a key or a cookie. */
export function issueCheckoutToken(tenantId: string, cookie: string | null | undefined, now = new Date()): string | null {
  const key = signingKey();
  if (!key || !usableCookie(cookie)) return null;
  const at = now.getTime();
  return encode(key, tenantId, { sessionId: randomId(), tokenId: randomId(), startedAt: at, issuedAt: at, cookieHash: cookieHash(cookie) });
}

/**
 * The session a token carries, when it is this store's, genuine, current, and
 * presented with the cookie it was issued to; else null. `startedAt` is when
 * the session's checkout page was served — the bot check's time floor.
 */
export function verifyCheckoutToken(
  tenantId: string, token: unknown, cookie: string | null | undefined, now = new Date(),
): { sessionId: string; tokenId: string; startedAt: number; issuedAt: number } | null {
  if (typeof token !== "string" || token.length > 300 || !usableCookie(cookie)) return null;
  const key = signingKey();
  if (!key) return null;
  const parts = token.split(".");
  if (parts.length !== 6) return null;
  const [sessionId, tokenId, started, issued, hash, mac] = parts;
  if (!ID_RE.test(sessionId) || !ID_RE.test(tokenId) || !MS_RE.test(started) || !MS_RE.test(issued)) return null;
  const claims: Claims = { sessionId, tokenId, startedAt: Number(started), issuedAt: Number(issued), cookieHash: hash };
  const age = now.getTime() - claims.issuedAt;
  if (age < -60_000 || age > CHECKOUT_TOKEN_TTL_MS || claims.startedAt > claims.issuedAt) return null;
  const expected = Buffer.from(sign(key, tenantId, claims));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const wanted = Buffer.from(cookieHash(cookie));
  const carried = Buffer.from(hash);
  if (wanted.length !== carried.length || !timingSafeEqual(wanted, carried)) return null;
  return { sessionId, tokenId, startedAt: claims.startedAt, issuedAt: claims.issuedAt };
}

/**
 * The checkout page's silent refresh. A current token presented with its own
 * cookie keeps its session and start time under a new token id — unless it is
 * younger than `CHECKOUT_TOKEN_REFRESH_AFTER_MS` (returned unchanged, so
 * refreshing cannot mint fresh submissions) or the session has lived
 * `CHECKOUT_SESSION_MAX_MS`. Anything else — expired, another browser's,
 * `restart` — starts a new session, exactly as loading the page again would
 * (its time floor starts now). Null without a key or a cookie.
 */
export function refreshCheckoutToken(
  tenantId: string, token: unknown, cookie: string | null | undefined, now = new Date(), opts: { restart?: boolean } = {},
): string | null {
  const key = signingKey();
  if (!key || !usableCookie(cookie)) return null;
  const current = opts.restart ? null : verifyCheckoutToken(tenantId, token, cookie, now);
  const at = now.getTime();
  if (!current || at - current.startedAt >= CHECKOUT_SESSION_MAX_MS) return issueCheckoutToken(tenantId, cookie, now);
  if (at - current.issuedAt < CHECKOUT_TOKEN_REFRESH_AFTER_MS) return token as string;
  return encode(key, tenantId, { ...current, tokenId: randomId(), issuedAt: at, cookieHash: cookieHash(cookie) });
}
