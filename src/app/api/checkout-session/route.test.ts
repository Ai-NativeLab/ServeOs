import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

/** The checkout page's silent token refresh (G6, #236 review fix). */

vi.mock("@/server/tenancy", () => ({
  getTenantBySlug: vi.fn(async (slug: string) => (slug === "roma" ? { id: "t-1", slug: "roma", status: "active" } : null)),
  isTenantServable: vi.fn(() => true),
}));

import { POST } from "./route";
import { issueCheckoutToken, verifyCheckoutToken, CHECKOUT_TOKEN_REFRESH_AFTER_MS } from "@/server/missed-orders/checkout-token";

const HOST = "roma.serveos.localhost:3000";
const COOKIE = "test-browser-cookie-aaaaaaaaaaaaaaaa";
const call = (body: Record<string, unknown>, opts: { cookie?: string | null; origin?: string | null } = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json", host: HOST };
  const origin = opts.origin === undefined ? `http://${HOST}` : opts.origin;
  if (origin) headers.origin = origin;
  const cookie = opts.cookie === undefined ? COOKIE : opts.cookie;
  if (cookie) headers.cookie = `serveos_checkout=${cookie}`;
  return POST(new NextRequest(`http://${HOST}/api/checkout-session`, { method: "POST", body: JSON.stringify({ slug: "roma", ...body }), headers }));
};

describe("POST /api/checkout-session", () => {
  it("re-issues a current token for the same session, bound to the same cookie", async () => {
    const old = new Date(Date.now() - CHECKOUT_TOKEN_REFRESH_AFTER_MS - 60_000);
    const token = issueCheckoutToken("t-1", COOKIE, old)!;
    const res = await call({ checkoutToken: token });
    expect(res.status).toBe(200);
    const { checkoutToken } = await res.json();
    expect(checkoutToken).not.toBe(token);
    expect(verifyCheckoutToken("t-1", checkoutToken, COOKIE)?.sessionId).toBe(verifyCheckoutToken("t-1", token, COOKIE, old)?.sessionId);
  });

  it("starts a new session, and sets the cookie, for a browser that has none", async () => {
    const res = await call({}, { cookie: null });
    expect(res.status).toBe(200);
    const set = res.headers.getSetCookie().find((c) => c.startsWith("serveos_checkout="));
    expect(set).toMatch(/HttpOnly/i);
    const value = set!.split(";")[0].split("=")[1];
    expect(verifyCheckoutToken("t-1", (await res.json()).checkoutToken, value)).not.toBeNull();
  });

  it("refuses a cross-site caller and an unknown store", async () => {
    expect((await call({}, { origin: "https://evil.example" })).status).toBe(403);
    const res = await POST(new NextRequest(`http://${HOST}/api/checkout-session`, {
      method: "POST", body: JSON.stringify({ slug: "nope" }), headers: { "content-type": "application/json", host: HOST, origin: `http://${HOST}` },
    }));
    expect(res.status).toBe(404);
  });
});
