import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// The proxy's only I/O: the store's default locale. Stubbed so this stays a
// no-database test, like the rest of the proxy suite.
const lookup = vi.hoisted(() => ({ fn: vi.fn<(slug: string) => Promise<string | null>>() }));
vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: lookup.fn }));

const { proxy, LOCALE_LOOKUP_TIMEOUT_MS } = await import("./proxy");

beforeEach(() => {
  vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
  lookup.fn.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function storefront(path: string, headers: Record<string, string> = {}, scheme = "https") {
  const host = "roma.serveos.tech";
  return proxy(new NextRequest(`${scheme}://${host}${path}`, { headers: { host, ...headers } }));
}
const locale = (res: Response) => res.headers.get("x-middleware-request-x-locale");
// The locale cookie only: a storefront page now also carries the visitor id
// and funnel session cookies (G14), which these cases are not about.
const setCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith("serveos-locale=")) ?? null;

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
    expect(setCookie(res)).toBeNull();
  });

  it("ignores an unsupported cookie value and uses the store default", async () => {
    lookup.fn.mockResolvedValue("ar");
    expect(locale(await storefront("/", { cookie: "serveos-locale=fr" }))).toBe("ar");
  });

  it("never trusts a client-sent x-locale header", async () => {
    lookup.fn.mockResolvedValue("en");
    expect(locale(await storefront("/", { "x-locale": "ar" }))).toBe("en");
  });

  it("does not rewrite or redirect storefront paths", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/pricing");
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("one lookup per shopper, not one per request", () => {
  it("remembers the resolved locale in the shopper's cookie for a year", async () => {
    lookup.fn.mockResolvedValue("en");
    const cookie = setCookie(await storefront("/")) ?? "";
    expect(cookie).toMatch(/^serveos-locale=en;/);
    expect(cookie).toMatch(/Path=\//i);
    expect(cookie).toMatch(/Max-Age=31536000/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    // The switch in the page reads and rewrites it, so it cannot be HttpOnly.
    expect(cookie).not.toMatch(/HttpOnly/i);
  });

  it("marks the cookie Secure behind a TLS-terminating proxy too", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/", { "x-forwarded-proto": "https" }, "http");
    expect(setCookie(res)).toMatch(/;\s*Secure/i);
  });

  it("omits Secure only on plain-http local development, where it would never be stored", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/", {}, "http");
    expect(setCookie(res)).toMatch(/^serveos-locale=ar;/);
    expect(setCookie(res)).not.toMatch(/;\s*Secure/i);
  });
});

describe("the proxy does not look a store up for requests that render no page", () => {
  it.each([
    "/api/orders", "/api/delivery-areas?slug=roma", "/manifest.webmanifest", "/icons/icon-192.png",
    "/icon.svg", "/apple-icon", "/images/hero.webp", "/robots.txt",
  ])("%s", async (path) => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront(path);
    expect(lookup.fn).not.toHaveBeenCalled();
    expect(setCookie(res)).toBeNull();
    // Still classified, so the route knows whose storefront it is.
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBe("roma");
  });

  it("still passes the shopper's own choice to an API route", async () => {
    const res = await storefront("/api/orders", { cookie: "serveos-locale=ar" });
    expect(locale(res)).toBe("ar");
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it("does not look up a tenant on non-storefront surfaces", async () => {
    const res = await proxy(new NextRequest("https://app.serveos.tech/dashboard", { headers: { host: "app.serveos.tech", cookie: "serveos-locale=ar" } }));
    expect(lookup.fn).not.toHaveBeenCalled();
    expect(locale(res)).toBeNull();
  });
});

describe("the proxy never hangs a storefront request on the database", () => {
  it("gives up on a slow lookup after a short timeout and serves the page in Arabic", async () => {
    vi.useFakeTimers();
    lookup.fn.mockReturnValue(new Promise(() => {})); // never settles
    const pending = storefront("/");
    await vi.advanceTimersByTimeAsync(LOCALE_LOOKUP_TIMEOUT_MS + 1);
    const res = await pending;
    expect(locale(res)).toBe("ar");
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBe("roma");
    // A guess is not remembered: the next request asks again.
    expect(setCookie(res)).toBeNull();
    expect(LOCALE_LOOKUP_TIMEOUT_MS).toBeLessThanOrEqual(500);
  });

  it("serves the page in Arabic, without a cookie, when the lookup fails", async () => {
    lookup.fn.mockRejectedValue(new Error("db down"));
    const res = await storefront("/");
    expect(locale(res)).toBe("ar");
    expect(setCookie(res)).toBeNull();
  });

  it("a lookup that fails AFTER the timeout does not surface as an unhandled rejection", async () => {
    vi.useFakeTimers();
    let reject!: (e: Error) => void;
    lookup.fn.mockReturnValue(new Promise((_, r) => { reject = r; }));
    const pending = storefront("/");
    await vi.advanceTimersByTimeAsync(LOCALE_LOOKUP_TIMEOUT_MS + 1);
    await pending;
    reject(new Error("late failure"));
    await vi.advanceTimersByTimeAsync(1);
  });

  it("serves an unknown store in Arabic and remembers nothing", async () => {
    lookup.fn.mockResolvedValue(null);
    const res = await storefront("/");
    expect(locale(res)).toBe("ar");
    expect(setCookie(res)).toBeNull();
  });
});

describe("?lang= — how a crawler reaches each language (G2)", () => {
  it("renders the requested language over the store default, and remembers it for a first visit", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/p/koshary?lang=en");
    expect(locale(res)).toBe("en");
    expect(lookup.fn).not.toHaveBeenCalled();
    expect(setCookie(res) ?? "").toMatch(/^serveos-locale=en;/);
  });

  it("renders the requested language over the shopper's cookie, but does not overwrite their choice", async () => {
    const res = await storefront("/p/koshary?lang=ar", { cookie: "serveos-locale=en" });
    expect(locale(res)).toBe("ar");
    expect(setCookie(res)).toBeNull();
  });

  it("ignores an unsupported value", async () => {
    lookup.fn.mockResolvedValue("ar");
    const res = await storefront("/?lang=fr");
    expect(locale(res)).toBe("ar");
  });
});
