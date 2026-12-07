import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// The checkout cookie the checkout token is bound to (G6, #236 review fix).
const lookup = vi.hoisted(() => ({ fn: vi.fn<(slug: string) => Promise<string | null>>() }));
vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: lookup.fn }));

const { proxy } = await import("./proxy");

beforeEach(() => {
  vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
  lookup.fn.mockResolvedValue("ar");
});
afterEach(() => vi.unstubAllEnvs());

const host = "roma.serveos.tech";
const visit = (path: string, cookie?: string) =>
  proxy(new NextRequest(`https://${host}${path}`, { headers: { host, ...(cookie ? { cookie } : {}) } }));
const checkoutSetCookie = (res: Response) =>
  (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith("serveos_checkout=")) ?? null;
const forwardedCookie = (res: Response) => res.headers.get("x-middleware-request-cookie") ?? "";

describe("the checkout cookie, set with the checkout page", () => {
  it("is set on the checkout page when the browser has none: first-party, HttpOnly, Secure over TLS, SameSite=Lax", async () => {
    const res = await visit("/checkout");
    const set = checkoutSetCookie(res);
    expect(set).toMatch(/^serveos_checkout=[A-Za-z0-9_-]{32,};/);
    expect(set).toMatch(/HttpOnly/i);
    expect(set).toMatch(/Secure/i);
    expect(set).toMatch(/SameSite=lax/i);
    expect(set).toMatch(/Path=\//);
    // The page renders in this same request, so it must see the value too.
    const value = set!.split(";")[0].split("=")[1];
    expect(forwardedCookie(res)).toContain(`serveos_checkout=${value}`);
  });

  it("is left alone when the browser already has one", async () => {
    const res = await visit("/checkout", "serveos_checkout=existing-cookie-value-aaaaaaaaaaaa");
    expect(checkoutSetCookie(res)).toBeNull();
  });

  it("is not set on other pages or on API calls", async () => {
    expect(checkoutSetCookie(await visit("/"))).toBeNull();
    expect(checkoutSetCookie(await visit("/api/orders"))).toBeNull();
  });
});
