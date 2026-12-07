import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  issueCheckoutToken, verifyCheckoutToken, refreshCheckoutToken, newCheckoutCookieValue,
  CHECKOUT_TOKEN_TTL_MS, CHECKOUT_TOKEN_REFRESH_AFTER_MS, CHECKOUT_SESSION_MAX_MS,
} from "./checkout-token";

const STORE = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const COOKIE = "browser-cookie-aaaaaaaaaaaaaaaaaaaaaaaa";

describe("the checkout token (missed-orders review)", () => {
  it("gives each checkout page its own server-made session, readable only for that store", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const a = issueCheckoutToken(STORE, COOKIE, now)!;
    const b = issueCheckoutToken(STORE, COOKIE, now)!;
    const sa = verifyCheckoutToken(STORE, a, COOKIE, now);
    expect(sa?.sessionId).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(verifyCheckoutToken(STORE, b, COOKIE, now)?.sessionId).not.toBe(sa?.sessionId);
    expect(verifyCheckoutToken(OTHER, a, COOKIE, now)).toBeNull();
  });

  it("refuses a forged, altered or expired token", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, COOKIE, now)!;
    const parts = token.split(".");
    expect(verifyCheckoutToken(STORE, ["victim-session-0000", ...parts.slice(1)].join("."), COOKIE, now)).toBeNull();
    for (const i of [2, 3]) {
      const altered = [...parts];
      altered[i] = String(Number(altered[i]) - 10_000);
      expect(verifyCheckoutToken(STORE, altered.join("."), COOKIE, now)).toBeNull();
    }
    expect(verifyCheckoutToken(STORE, "anything", COOKIE, now)).toBeNull();
    expect(verifyCheckoutToken(STORE, undefined, COOKIE, now)).toBeNull();
    expect(verifyCheckoutToken(STORE, token, COOKIE, new Date(now.getTime() + CHECKOUT_TOKEN_TTL_MS + 1))).toBeNull();
  });
});

describe("the checkout token is bound to the browser and short-lived (G6 review fix)", () => {
  it("lives two hours", () => {
    expect(CHECKOUT_TOKEN_TTL_MS).toBe(2 * 60 * 60 * 1000);
  });

  it("carries a hash of the first-party cookie, and is refused with any other cookie or none", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, COOKIE, now)!;
    const hash = createHash("sha256").update(COOKIE).digest("base64url").slice(0, 22);
    expect(token.split(".")).toContain(hash);
    expect(token).not.toContain(COOKIE);
    expect(verifyCheckoutToken(STORE, token, COOKIE, now)).not.toBeNull();
    expect(verifyCheckoutToken(STORE, token, "another-browser-cookie-bbbbbbbbbbbbbbbb", now)).toBeNull();
    expect(verifyCheckoutToken(STORE, token, undefined, now)).toBeNull();
    expect(issueCheckoutToken(STORE, undefined, now)).toBeNull();
  });

  it("a fresh cookie value is random and long", () => {
    const a = newCheckoutCookieValue();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(newCheckoutCookieValue()).not.toBe(a);
  });

  it("a silent refresh keeps the session and its start, under a new token id that lives two more hours", () => {
    const start = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, COOKIE, start)!;
    const first = verifyCheckoutToken(STORE, token, COOKIE, start)!;
    const later = new Date(start.getTime() + 90 * 60_000);
    const refreshed = refreshCheckoutToken(STORE, token, COOKIE, later)!;
    const next = verifyCheckoutToken(STORE, refreshed, COOKIE, later)!;
    expect(next.sessionId).toBe(first.sessionId);
    expect(next.startedAt).toBe(first.startedAt);
    expect(next.tokenId).not.toBe(first.tokenId);
    const pastFirst = new Date(start.getTime() + CHECKOUT_TOKEN_TTL_MS + 60_000);
    expect(verifyCheckoutToken(STORE, token, COOKIE, pastFirst)).toBeNull();
    expect(verifyCheckoutToken(STORE, refreshed, COOKIE, pastFirst)?.sessionId).toBe(first.sessionId);
  });

  it("a young token is not re-issued (so refreshing cannot mint uses), and a token replayed from another browser starts a new session there", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, COOKIE, now)!;
    const soon = new Date(now.getTime() + CHECKOUT_TOKEN_REFRESH_AFTER_MS - 1000);
    expect(refreshCheckoutToken(STORE, token, COOKIE, soon)).toBe(token);
    const elsewhere = refreshCheckoutToken(STORE, token, "another-browser-cookie-bbbbbbbbbbbbbbbb", soon)!;
    const there = verifyCheckoutToken(STORE, elsewhere, "another-browser-cookie-bbbbbbbbbbbbbbbb", soon)!;
    expect(there.sessionId).not.toBe(verifyCheckoutToken(STORE, token, COOKIE, soon)!.sessionId);
    expect(there.startedAt).toBe(soon.getTime());
  });

  it("an expired token, a restart, or a session past its longest life starts a new session", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, COOKIE, now)!;
    const sid = verifyCheckoutToken(STORE, token, COOKIE, now)!.sessionId;
    const expired = new Date(now.getTime() + CHECKOUT_TOKEN_TTL_MS + 1);
    expect(verifyCheckoutToken(STORE, refreshCheckoutToken(STORE, token, COOKIE, expired)!, COOKIE, expired)!.sessionId).not.toBe(sid);
    const later = new Date(now.getTime() + 60 * 60_000);
    expect(verifyCheckoutToken(STORE, refreshCheckoutToken(STORE, token, COOKIE, later, { restart: true })!, COOKIE, later)!.sessionId).not.toBe(sid);
    let t = token;
    let at = now;
    while (at.getTime() - now.getTime() < CHECKOUT_SESSION_MAX_MS) {
      at = new Date(at.getTime() + 90 * 60_000);
      t = refreshCheckoutToken(STORE, t, COOKIE, at)!;
    }
    expect(verifyCheckoutToken(STORE, t, COOKIE, at)!.sessionId).not.toBe(sid);
  });
});
