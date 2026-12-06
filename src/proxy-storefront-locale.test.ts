import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// The proxy's only I/O: the store's default locale. Stubbed so this stays a
// no-database test, like the rest of the proxy suite.
const lookup = vi.hoisted(() => ({ fn: vi.fn<(slug: string) => Promise<string | null>>() }));
vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: lookup.fn }));

const { proxy } = await import("./proxy");

beforeEach(() => {
  vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
  lookup.fn.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

function storefront(path: string, headers: Record<string, string> = {}) {
  const host = "roma.serveos.tech";
  return proxy(new NextRequest(`http://${host}${path}`, { headers: { host, ...headers } }));
}
const locale = (res: Response) => res.headers.get("x-middleware-request-x-locale");

describe("proxy locale handling on the storefront surface", () => {
  it("declares the store's default locale when the shopper has not chosen one", async () => {
    lookup.fn.mockResolvedValue("ar");
    expect(locale(await storefront("/"))).toBe("ar");
    expect(lookup.fn).toHaveBeenCalledWith("roma");
  });

  it("declares English for a store whose default is English", async () => {
    lookup.fn.mockResolvedValue("en");
    expect(locale(await storefront("/checkout"))).toBe("en");
  });

  it("lets the shopper's cookie win over the store default, without a lookup", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/", { cookie: "serveos-locale=en" });
    expect(locale(res)).toBe("en");
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it("ignores an unsupported cookie value and uses the store default", async () => {
    lookup.fn.mockResolvedValue("ar");
    expect(locale(await storefront("/", { cookie: "serveos-locale=fr" }))).toBe("ar");
  });

  it("never trusts a client-sent x-locale header", async () => {
    lookup.fn.mockResolvedValue("en");
    expect(locale(await storefront("/", { "x-locale": "ar" }))).toBe("en");
  });

  it("falls back to English for an unknown store", async () => {
    lookup.fn.mockResolvedValue(null);
    expect(locale(await storefront("/"))).toBe("en");
  });

  it("still serves the storefront, in English, when the lookup fails", async () => {
    lookup.fn.mockRejectedValue(new Error("db down"));
    const res = await storefront("/");
    expect(locale(res)).toBe("en");
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBe("roma");
  });

  it("does not rewrite or redirect storefront paths", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/pricing");
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
  });

  it("does not look up a tenant on non-storefront surfaces", async () => {
    await proxy(new NextRequest("http://app.serveos.tech/dashboard", { headers: { host: "app.serveos.tech", cookie: "serveos-locale=ar" } }));
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it("leaves the dashboard without a locale even when the shopper cookie is present", async () => {
    const res = await proxy(new NextRequest("http://app.serveos.tech/dashboard", { headers: { host: "app.serveos.tech", cookie: "serveos-locale=ar" } }));
    expect(locale(res)).toBeNull();
  });
});
