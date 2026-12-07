import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";

// The storefront branch reads the store's default locale; stubbed so this
// suite stays database-free. Its behaviour is covered in
// proxy-storefront-locale.test.ts.
vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: async () => "ar" }));

const { proxy } = await import("./proxy");

afterEach(() => vi.unstubAllEnvs());

function run(host: string, extraHeaders: Record<string, string> = {}) {
  return proxy(
    new NextRequest(`http://${host}/api/health`, {
      headers: { host, ...extraHeaders },
    }),
  );
}

// NextResponse.next() encodes its verdict in response headers:
//   x-middleware-rewrite      → present only when a rewrite happened
//   x-middleware-request-*    → the request headers passed to the route
//   x-middleware-override-headers → the full list of forwarded header keys
describe("proxy() passes /api/health through unrewritten", () => {
  it.each([
    ["serveos.tech", "marketing"], // prod apex
    ["www.serveos.tech", "marketing"], // prod www
    ["ghost.serveos.tech", "storefront"], // unknown tenant still passes through
  ])("%s → surface %s, no rewrite", async (host, surface) => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const res = await run(host);
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-surface")).toBe(surface);
  });

  it("qa apex (ROOT_DOMAIN=qa.serveos.tech) → marketing, no rewrite", async () => {
    vi.stubEnv("ROOT_DOMAIN", "qa.serveos.tech");
    const res = await run("qa.serveos.tech");
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-surface")).toBe("marketing");
  });

  it("sets the tenant slug for a storefront host", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const res = await run("roma.serveos.tech");
    expect(res.headers.get("x-middleware-request-x-surface")).toBe("storefront");
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBe("roma");
  });

  it("strips a spoofed x-tenant-slug on non-storefront hosts", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const res = await run("www.serveos.tech", { "x-tenant-slug": "evil" });
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBeNull();
    expect(res.headers.get("x-middleware-override-headers")).not.toContain(
      "x-tenant-slug",
    );
  });
});

function marketingRequest(host: string, path: string) {
  return new NextRequest(new URL(`http://${host}${path}`), { headers: { host } });
}

describe("proxy locale handling on the marketing surface", () => {
  it("rewrites / to /ar and stamps the Arabic locale", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("serveos.localhost", "/"));
    expect(res.headers.get("x-middleware-rewrite")).toContain("/ar");
    expect(res.headers.get("x-middleware-request-x-locale")).toBe("ar");
  });

  it("passes /en through with the English locale", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("serveos.localhost", "/en"));
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-locale")).toBe("en");
  });

  it("redirects /ar to the canonical root", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("serveos.localhost", "/ar"));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("http://serveos.localhost/");
  });

  it("never rewrites the storefront surface, which declares the store's own locale", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("roma.serveos.localhost", "/"));
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-locale")).toBe("ar");
    expect(res.headers.get("x-middleware-request-x-tenant-slug")).toBe("roma");
  });

  it("leaves /login on the marketing host untouched", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("serveos.localhost", "/login"));
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-locale")).toBeNull();
  });

  it("still passes /api/health through on the marketing host", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.localhost");
    const res = await proxy(marketingRequest("serveos.localhost", "/api/health"));
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-locale")).toBeNull();
  });
});

describe("proxy and the theme preview link (#196)", () => {
  const preview = (host: string, path: string, headers: Record<string, string> = {}) =>
    proxy(new NextRequest(`http://${host}${path}`, { headers: { host, cookie: "serveos-locale=en", ...headers } }));

  it("declares the preview token to the root layout, so <body> carries the draft from the first byte", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const res = await preview("roma.serveos.tech", "/?themePreview=abc_DEF-123");
    expect(res.headers.get("x-middleware-request-x-theme-preview")).toBe("abc_DEF-123");
  });

  it("marks the preview response noindex and no-referrer, so the link never leaks or gets indexed", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const res = await preview("roma.serveos.tech", "/?themePreview=abc");
    expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("strips a spoofed header and sets nothing without a token, or off the storefront", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const plain = await preview("roma.serveos.tech", "/", { "x-theme-preview": "forged" });
    expect(plain.headers.get("x-middleware-request-x-theme-preview")).toBeNull();
    expect(plain.headers.get("x-robots-tag")).toBeNull();
    const dashboard = await preview("app.serveos.tech", "/?themePreview=abc", { "x-theme-preview": "forged" });
    expect(dashboard.headers.get("x-middleware-request-x-theme-preview")).toBeNull();
  });
});
