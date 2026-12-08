import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { CustomHostMatch } from "@/server/domains/host-lookup";

// The proxy's I/O, stubbed: the store's default locale and the custom-host
// lookup. The DB-backed path is covered in src/server/domains/custom-domain-e2e.test.ts.
const io = vi.hoisted(() => ({
  locale: vi.fn<(slug: string) => Promise<string | null>>(),
  host: vi.fn<(host: string) => Promise<CustomHostMatch | null>>(),
}));
vi.mock("@/server/tenancy/default-locale", () => ({ getTenantDefaultLocale: io.locale }));
vi.mock("@/server/domains/host-lookup", async (orig) => ({
  ...(await orig<typeof import("@/server/domains/host-lookup")>()),
  lookupCustomDomainHost: io.host,
}));

const { proxy, CUSTOM_DOMAIN_LOOKUP_TIMEOUT_MS } = await import("./proxy");

beforeEach(() => {
  vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
  io.locale.mockReset().mockResolvedValue("ar");
  io.host.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function request(host: string, path = "/", headers: Record<string, string> = {}) {
  return proxy(new NextRequest(`https://${host}${path}`, { headers: { host, ...headers } }));
}
const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

const roma: CustomHostMatch = { slug: "roma", primary: "www.mystore.com", isAlias: false };

describe("proxy on a custom domain", () => {
  it("serves the owning store's storefront for its primary host", async () => {
    io.host.mockResolvedValue(roma);
    const res = await request("www.mystore.com", "/");
    expect(io.host).toHaveBeenCalledWith("www.mystore.com");
    expect(res.status).toBe(200);
    expect(fwd(res, "x-surface")).toBe("storefront");
    expect(fwd(res, "x-tenant-slug")).toBe("roma");
    expect(fwd(res, "x-locale")).toBe("ar");
    expect(io.locale).toHaveBeenCalledWith("roma");
  });

  it("ignores a client-sent x-tenant-slug and uses the resolved store", async () => {
    io.host.mockResolvedValue(roma);
    const res = await request("www.mystore.com", "/checkout", { "x-tenant-slug": "evil", "x-surface": "dashboard" });
    expect(fwd(res, "x-tenant-slug")).toBe("roma");
    expect(fwd(res, "x-surface")).toBe("storefront");
  });

  it("308s the companion host to the primary, keeping path and query", async () => {
    io.host.mockResolvedValue({ ...roma, isAlias: true });
    const res = await request("mystore.com", "/order/tok?x=1");
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://www.mystore.com/order/tok?x=1");
  });

  it("is not an open redirect: a protocol-relative path stays on the primary host", async () => {
    io.host.mockResolvedValue({ ...roma, isAlias: true });
    const res = await request("mystore.com", "//evil.example/x");
    expect(new URL(res.headers.get("location")!).host).toBe("www.mystore.com");
  });

  it.each(["/dashboard", "/admin", "/login", "/register", "/subscribe", "/en", "/api/pos/v1/sales", "/api/dashboard/orders"])(
    "never serves the platform path %s",
    async (path) => {
      io.host.mockResolvedValue(roma);
      const res = await request("www.mystore.com", path);
      expect(res.status).toBe(404);
      expect(fwd(res, "x-surface")).toBeNull();
    },
  );

  it("keeps today's routing (marketing) for a host that is not a custom domain", async () => {
    io.host.mockResolvedValue(null);
    const res = await request("unknown.example", "/");
    expect(res.status).toBe(200);
    expect(fwd(res, "x-surface")).toBe("marketing");
    expect(fwd(res, "x-tenant-slug")).toBeNull();
  });

  it("answers 503 — not marketing, not another store — when the lookup is slow", async () => {
    vi.useFakeTimers();
    io.host.mockReturnValue(new Promise(() => undefined));
    const pending = request("www.mystore.com", "/");
    await vi.advanceTimersByTimeAsync(CUSTOM_DOMAIN_LOOKUP_TIMEOUT_MS + 1);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(fwd(res, "x-surface")).toBeNull();
  });

  it("answers 503 when the lookup fails", async () => {
    io.host.mockRejectedValue(new Error("pool exhausted"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await request("www.mystore.com", "/");
    expect(res.status).toBe(503);
  });

  it.each(["roma.serveos.tech", "app.serveos.tech", "www.serveos.tech", "serveos.tech", "localhost:3000", "x.vercel.app"])(
    "does no lookup for %s",
    async (host) => {
      await request(host, "/api/health");
      expect(io.host).not.toHaveBeenCalled();
    },
  );

  it("leaves the slug address serving (canonical, not redirect — spec D2)", async () => {
    const res = await request("roma.serveos.tech", "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(fwd(res, "x-tenant-slug")).toBe("roma");
  });
});
