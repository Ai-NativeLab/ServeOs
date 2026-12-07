import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { presetTokens } from "@/server/themes/presets";
import type { StoredTheme } from "@/server/themes/tokens";

/**
 * The root layout on the storefront surface. Everything around it is stubbed
 * (headers, tenant, theme read, fonts) — what is under test is which theme
 * <body> carries, since pop-ups render into <body>.
 */
let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("./fonts", () => ({
  bricolage: { variable: "f-bricolage" }, spaceGrotesk: { variable: "f-space" },
  jetbrainsMono: { variable: "f-mono" }, plexArabic: { variable: "f-plex" },
}));
vi.mock("@/server/tenancy/storefront-metadata", () => ({ getStorefrontMetadata: async () => null, PLATFORM_ICONS: {} }));
vi.mock("@/server/tenancy/request-tenant", () => ({
  getRequestTenantBySlug: async () => ({ id: "tenant-1", primaryColor: "#0F172A" }),
}));
const draft: StoredTheme = { v: 1, preset: "dark_luxe", tokens: presetTokens("dark_luxe", "restaurant") };
const published: StoredTheme = { v: 1, preset: "warm_bistro", tokens: presetTokens("warm_bistro", "restaurant") };
const resolveStorefrontTheme = vi.fn(async (_tenantId: string, token: string | null) =>
  token === "live-token" ? { theme: draft, status: "preview" } : { theme: published, status: token ? "expired" : "live" });
vi.mock("@/server/themes/storefront", () => ({ resolveStorefrontTheme: (...a: [string, string | null]) => resolveStorefrontTheme(...a) }));

const { default: RootLayout } = await import("./layout");

async function body(headers: Record<string, string>): Promise<string> {
  requestHeaders = new Headers(headers);
  const html = renderToStaticMarkup(await RootLayout({ children: null }));
  return /<body[^>]*>/.exec(html)?.[0] ?? "";
}

beforeEach(() => resolveStorefrontTheme.mockClear());

describe("root layout <body> theme on the storefront", () => {
  const storefront = { "x-surface": "storefront", "x-tenant-slug": "roma" };

  it("carries the DRAFT on the very first render of a preview request (the proxy's x-theme-preview)", async () => {
    const tag = await body({ ...storefront, "x-theme-preview": "live-token" });
    expect(resolveStorefrontTheme).toHaveBeenCalledWith("tenant-1", "live-token");
    expect(tag).toContain("--background:#121212");
  });

  it("carries the published theme for shoppers", async () => {
    const tag = await body(storefront);
    expect(resolveStorefrontTheme).toHaveBeenCalledWith("tenant-1", null);
    expect(tag).toContain(`--background:${published.tokens.background}`);
  });

  it("reads no theme off the storefront", async () => {
    const tag = await body({ "x-surface": "dashboard" });
    expect(resolveStorefrontTheme).not.toHaveBeenCalled();
    expect(tag).not.toContain("style=");
  });
});

describe("theme fonts load only on the storefront surface (#196)", () => {
  it("the root layout puts no theme font on <html>, on any surface", async () => {
    for (const surface of ["storefront", "dashboard", "marketing"]) {
      requestHeaders = new Headers({ "x-surface": surface, "x-tenant-slug": "roma" });
      const html = renderToStaticMarkup(await RootLayout({ children: null }));
      expect(/<html[^>]*class="([^"]*)"/.exec(html)?.[1], surface).toBe("f-bricolage f-space f-mono f-plex");
    }
  });
});
