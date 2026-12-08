import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { clearDefaultLocaleCache } from "@/server/tenancy/default-locale";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { seedDefaultPlans, startTrial } from "@/server/subscription";
import { proxy } from "@/proxy";
import { FakeDomainProvider } from "./fake-provider";
import { clearCustomDomainHostCache } from "./host-lookup";
import { addCustomDomain, refreshCustomDomain, removeCustomDomain } from "./service";

/**
 * The definition of done for #234, end to end against the real database and
 * the fake provider: a store answers on the merchant's own domain over HTTPS,
 * its companion redirects, and nothing else ever resolves.
 */
const ROOT = "serveos.tech";
const audit = { actorUserId: null, fingerprint: emptyFingerprint(), roleKey: "owner" };

async function store(slug: string, defaultLocale = "en") {
  await seedDefaultPlans();
  const [t] = await db.insert(tenants).values({ slug, name: slug, country: "EG", status: "active", defaultLocale }).returning();
  await startTrial(t.id, "enterprise");
  return t;
}

function get(host: string, path = "/") {
  return proxy(new NextRequest(`https://${host}${path}`, { headers: { host, "x-forwarded-proto": "https" } }));
}
const fwd = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

let provider: FakeDomainProvider;
beforeEach(() => {
  vi.stubEnv("ROOT_DOMAIN", ROOT);
  provider = new FakeDomainProvider();
  clearCustomDomainHostCache();
  clearDefaultLocaleCache();
});
afterEach(() => vi.unstubAllEnvs());

async function goLive(tenantId: string, input: string) {
  const deps = { provider, root: ROOT, audit };
  const view = await addCustomDomain(tenantId, input, deps);
  for (const h of view.hosts) {
    provider.setOwnershipVerified(h.hostname);
    provider.setDnsConfigured(h.hostname);
  }
  const { view: live } = await refreshCustomDomain(tenantId, { ...deps, force: true });
  clearCustomDomainHostCache();
  return live;
}

describe("a store on its own domain", () => {
  it("answers over HTTPS on the merchant's domain as that store's storefront", async () => {
    const roma = await store("roma");
    expect((await goLive(roma.id, "www.mystore.com")).status).toBe("certificate_issued");

    const res = await get("www.mystore.com", "/");
    expect(res.status).toBe(200);
    expect(fwd(res, "x-surface")).toBe("storefront");
    expect(fwd(res, "x-tenant-slug")).toBe("roma");
    // The store's own default language, resolved through the mapped slug,
    // and remembered with a Secure cookie on this host.
    expect(fwd(res, "x-locale")).toBe("en");
    expect(res.headers.get("set-cookie")).toMatch(/serveos-locale=en.*Secure/i);
    expect(res.headers.get("set-cookie")).not.toMatch(/domain=/i);
  });

  it("redirects the apex companion to the www primary with a 308", async () => {
    const roma = await store("roma");
    await goLive(roma.id, "www.mystore.com");
    const res = await get("mystore.com", "/checkout");
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://www.mystore.com/checkout");
  });

  it("never serves the dashboard on the merchant's domain", async () => {
    const roma = await store("roma");
    await goLive(roma.id, "www.mystore.com");
    expect((await get("www.mystore.com", "/dashboard")).status).toBe(404);
    expect((await get("www.mystore.com", "/login")).status).toBe(404);
  });

  it("keeps the slug address serving the same store", async () => {
    const roma = await store("roma");
    await goLive(roma.id, "www.mystore.com");
    const res = await get("roma.serveos.tech", "/");
    expect(res.status).toBe(200);
    expect(fwd(res, "x-tenant-slug")).toBe("roma");
  });

  it("never resolves a host that has not been live, nor one store's host to another", async () => {
    const roma = await store("roma");
    const nobio = await store("nobio");
    await goLive(roma.id, "www.mystore.com");
    // nobio's domain is added and even ownership-verified, but DNS never pointed here.
    await addCustomDomain(nobio.id, "shop.nobio.com", { provider, root: ROOT, audit });
    provider.setOwnershipVerified("shop.nobio.com");
    await refreshCustomDomain(nobio.id, { provider, root: ROOT, audit, force: true });
    clearCustomDomainHostCache();

    const pending = await get("shop.nobio.com", "/");
    expect(fwd(pending, "x-surface")).toBe("marketing");
    expect(fwd(pending, "x-tenant-slug")).toBeNull();
    expect(fwd(await get("www.mystore.com", "/"), "x-tenant-slug")).toBe("roma");
  });

  it("stops resolving once removed", async () => {
    const roma = await store("roma");
    await goLive(roma.id, "www.mystore.com");
    await removeCustomDomain(roma.id, { provider, root: ROOT, audit });
    clearCustomDomainHostCache();
    const res = await get("www.mystore.com", "/");
    expect(fwd(res, "x-surface")).toBe("marketing");
    expect(fwd(res, "x-tenant-slug")).toBeNull();
  });
});
