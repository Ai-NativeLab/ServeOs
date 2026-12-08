import { describe, it, expect, afterEach, vi } from "vitest";
import { db } from "@/db/client";
import { tenants } from "./schema";
import { readFileSync } from "node:fs";
import { buildStorefrontMetadata, getStorefrontMetadata, getStorefrontHomeMetadata, PLATFORM_ICONS } from "./storefront-metadata";

const STORAGE = "https://proj.supabase.co";
const OWN_LOGO = `${STORAGE}/storage/v1/object/public/media/t-1/logo/roma.png`;

describe("buildStorefrontMetadata", () => {
  const roma = { name: "Pizza Roma", tagline: "Wood-fired since 1998", logoUrl: OWN_LOGO };
  const build = (t: typeof roma | { name: string; tagline: string | null; logoUrl: string | null }) =>
    buildStorefrontMetadata(t, STORAGE);

  it("titles the page with the store's name and describes it with its tagline", () => {
    const m = build(roma);
    expect(m.title).toBe("Pizza Roma");
    expect(m.description).toBe("Wood-fired since 1998");
  });

  it("previews a shared link with the store's name and its uploaded logo", () => {
    const m = build(roma);
    expect(m.openGraph).toMatchObject({
      title: "Pizza Roma", description: "Wood-fired since 1998", siteName: "Pizza Roma",
      images: [{ url: OWN_LOGO }],
    });
    expect(m.twitter).toMatchObject({ card: "summary", title: "Pizza Roma", images: [OWN_LOGO] });
  });

  // A link preview is fetched by every unfurler that sees the store's URL. A
  // logo field pointing at someone else's server would make the platform
  // vouch for, and send traffic to, an address it does not control.
  it("uses the logo as the social image only when it is on our own storage", () => {
    for (const logoUrl of [
      "https://cdn.example/roma.png",
      "https://proj.supabase.co.evil.example/storage/v1/object/public/media/t-1/logo/roma.png",
      `${STORAGE}/elsewhere/roma.png`,
    ]) {
      const m = build({ ...roma, logoUrl });
      expect(m.openGraph, logoUrl).not.toHaveProperty("images");
      expect(m.twitter, logoUrl).not.toHaveProperty("images");
    }
    const unconfigured = buildStorefrontMetadata(roma, undefined);
    expect(unconfigured.openGraph).not.toHaveProperty("images");
  });

  it("makes the logo the ONLY icon, so no platform icon can outrank it in the tab", () => {
    expect(build(roma).icons).toEqual({
      icon: [{ url: OWN_LOGO }],
      shortcut: [{ url: OWN_LOGO }],
      apple: [{ url: OWN_LOGO }],
    });
    // Any http(s) logo is fine as an icon — the storefront already renders it.
    const external = build({ ...roma, logoUrl: "https://cdn.example/roma.png" }).icons;
    expect(external).toMatchObject({ icon: [{ url: "https://cdn.example/roma.png" }] });
    expect(JSON.stringify(external)).not.toMatch(/favicon\.ico|icon\.svg|apple-icon/);
  });

  it("falls back to the platform icons, and no images, when the store has no logo", () => {
    const m = build({ ...roma, logoUrl: null });
    expect(m.icons).toEqual(PLATFORM_ICONS);
    expect(m.openGraph).not.toHaveProperty("images");
    expect(m.twitter).not.toHaveProperty("images");
  });

  it("ignores a logo that is not an http(s) URL", () => {
    const m = build({ ...roma, logoUrl: "javascript:alert(1)" });
    expect(m.icons).toEqual(PLATFORM_ICONS);
    expect(m.openGraph).not.toHaveProperty("images");
  });

  it("omits the description when there is no tagline", () => {
    expect(build({ ...roma, tagline: null }).description).toBeUndefined();
  });
});

describe("platform icons", () => {
  it("are the three the app has always served", () => {
    expect(PLATFORM_ICONS).toEqual({
      icon: [
        { url: "/favicon.ico", sizes: "256x256", type: "image/x-icon" },
        { url: "/icon.svg", sizes: "any", type: "image/svg+xml" },
      ],
      apple: [{ url: "/apple-icon", sizes: "180x180", type: "image/png" }],
    });
  });

  // Next ALWAYS prepends a file-based app/favicon.ico to the icon list, ahead
  // of anything generateMetadata returns — which is what kept the platform's
  // icon in a store's tab. The file is served from public/ instead and named
  // explicitly, so the storefront can leave it out.
  it("favicon.ico is not a file-based metadata icon", () => {
    expect(() => readFileSync("src/app/favicon.ico")).toThrow();
    expect(readFileSync("public/favicon.ico").byteLength).toBeGreaterThan(0);
  });
});

describe("one tenant lookup per request", () => {
  // React's cache() only memoises inside a server render, so this pins the
  // wiring: the layout's metadata, the layout's body and the storefront pages
  // must all ask through the same cached getter.
  it("the layout, its metadata and the storefront pages share the cached getter", () => {
    for (const file of [
      "src/app/layout.tsx", "src/app/page.tsx", "src/app/checkout/page.tsx",
      "src/app/order/[token]/page.tsx", "src/app/account/page.tsx", "src/server/tenancy/storefront-metadata.ts",
    ]) {
      const src = readFileSync(file, "utf8");
      expect(src, file).toMatch(/getRequestTenantBySlug/);
      expect(src, file).not.toMatch(/\bgetTenantBySlug\b/);
    }
    expect(readFileSync("src/server/tenancy/request-tenant.ts", "utf8")).toMatch(/cache\(/);
  });
});

describe("getStorefrontMetadata", () => {
  it("returns the tenant's metadata on the storefront surface", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Pizza Roma", country: "EG", status: "active", tagline: "Wood-fired" });
    const m = await getStorefrontMetadata("storefront", "roma");
    expect(m?.title).toBe("Pizza Roma");
  });

  it("returns null off the storefront surface so other surfaces keep their metadata", async () => {
    await db.insert(tenants).values({ slug: "roma", name: "Pizza Roma", country: "EG", status: "active" });
    expect(await getStorefrontMetadata("dashboard", "roma")).toBeNull();
    expect(await getStorefrontMetadata("marketing", null)).toBeNull();
  });

  it("returns null for an unknown store", async () => {
    expect(await getStorefrontMetadata("storefront", "nope")).toBeNull();
  });
});

describe("the store's canonical address (custom domains, #234)", () => {
  afterEach(() => vi.unstubAllEnvs());
  const base = { name: "Pizza Roma", tagline: null, logoUrl: null, slug: "roma" };

  it("points og:url and the metadata base at the live custom domain", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    const m = buildStorefrontMetadata({ ...base, customDomain: "www.mystore.com", customDomainLive: true }, STORAGE);
    expect(m.metadataBase?.toString()).toBe("https://www.mystore.com/");
    expect(m.openGraph).toMatchObject({ url: "https://www.mystore.com" });
  });

  it("stays on the slug address when the store has no live custom domain", () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    for (const t of [
      { ...base, customDomain: null, customDomainLive: false },
      { ...base, customDomain: "www.mystore.com", customDomainLive: false },
    ]) {
      const m = buildStorefrontMetadata(t, STORAGE);
      expect(m.metadataBase?.toString()).toBe("https://roma.serveos.tech/");
      expect(m.openGraph).toMatchObject({ url: "https://roma.serveos.tech" });
    }
  });

  it("gives the storefront home a canonical link to the primary address", async () => {
    vi.stubEnv("ROOT_DOMAIN", "serveos.tech");
    await db.insert(tenants).values({
      slug: "roma", name: "Pizza Roma", country: "EG", status: "active",
      customDomain: "www.mystore.com", customDomainLive: true,
    });
    expect(await getStorefrontHomeMetadata("storefront", "roma")).toEqual({
      alternates: { canonical: "https://www.mystore.com/" },
    });
    expect(await getStorefrontHomeMetadata("marketing", null)).toEqual({});
  });
});
