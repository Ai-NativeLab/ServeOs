import { describe, it, expect } from "vitest";
import { issueCheckoutToken, verifyCheckoutToken, CHECKOUT_TOKEN_TTL_MS } from "./checkout-token";

const STORE = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";

describe("the checkout token (missed-orders review)", () => {
  it("gives each checkout page its own server-made session, readable only for that store", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const a = issueCheckoutToken(STORE, now)!;
    const b = issueCheckoutToken(STORE, now)!;
    const sa = verifyCheckoutToken(STORE, a, now);
    expect(sa?.sessionId).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(verifyCheckoutToken(STORE, b, now)?.sessionId).not.toBe(sa?.sessionId);
    expect(verifyCheckoutToken(OTHER, a, now)).toBeNull();
  });

  it("refuses a forged, altered or expired token", () => {
    const now = new Date("2026-12-08T10:00:00Z");
    const token = issueCheckoutToken(STORE, now)!;
    const [sid, at, mac] = token.split(".");
    expect(verifyCheckoutToken(STORE, `victim-session-0000.${at}.${mac}`, now)).toBeNull();
    expect(verifyCheckoutToken(STORE, `${sid}.${Number(at) + 1}.${mac}`, now)).toBeNull();
    expect(verifyCheckoutToken(STORE, "anything", now)).toBeNull();
    expect(verifyCheckoutToken(STORE, undefined, now)).toBeNull();
    expect(verifyCheckoutToken(STORE, token, new Date(now.getTime() + CHECKOUT_TOKEN_TTL_MS + 1))).toBeNull();
  });
});
