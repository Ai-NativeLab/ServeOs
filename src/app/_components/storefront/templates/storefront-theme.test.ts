import { describe, it, expect } from "vitest";
import React from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { RestaurantStorefront } from "./RestaurantStorefront";
import { RetailStorefront } from "./RetailStorefront";
import { VERTICAL_ACCENTS } from "@/server/verticals";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { presetTokens } from "@/server/themes/presets";
import { storefrontThemeStyle } from "@/server/themes/render";

const base = {
  banners: [], menu: { categories: [] }, branches: [], branchSummaries: [], activeBranch: null,
  openState: null, paused: false, orderingEnabled: true, slug: "roma", popularIds: [], whatsappNumber: null,
};
const tenant = (primaryColor: string) => ({
  name: "Roma", logoUrl: null, coverImageUrl: null, tagline: null, cuisine: null, currency: "EGP", primaryColor,
});

function mainTag(el: React.ReactElement): string {
  return /<main[^>]*>/.exec(renderToStaticMarkup(el))?.[0] ?? "";
}

/** The pre-theme shell expression, rendered the way React renders it. */
function legacyStyleAttr(primaryColor: string, accent: string): string {
  const brand = resolveStorefrontAccent(primaryColor, accent);
  const style = { "--primary": brand.accent, "--primary-ink": brand.ink, ...brandStyle(brand) } as React.CSSProperties;
  return /style="([^"]*)"/.exec(renderToStaticMarkup(React.createElement("main", { style })))?.[1] ?? "";
}

describe("storefront theme injection", () => {
  it("a store without a theme renders the exact pre-theme style (merchant colour or vertical accent)", () => {
    for (const color of ["#1E3A8A", "#FDE047", "#0F172A"]) {
      const tag = mainTag(React.createElement(RestaurantStorefront, { ...base, tenant: tenant(color) }));
      expect(tag).toContain(`style="${legacyStyleAttr(color, VERTICAL_ACCENTS.restaurant)}"`);
      const shop = mainTag(React.createElement(RetailStorefront, { ...base, tenant: tenant(color), themeStyle: null }));
      expect(shop).toContain(`style="${legacyStyleAttr(color, VERTICAL_ACCENTS.retail)}"`);
    }
  });

  it("a published theme replaces the style with its compiled variables, server-rendered", () => {
    const themeStyle = storefrontThemeStyle({
      v: 1, preset: "classic",
      tokens: { ...presetTokens("classic", "restaurant"), background: "#121212", surface: "#1e1e1e", text: "#f2ede4", mutedText: "#a39e93" },
    });
    const tag = mainTag(React.createElement(RestaurantStorefront, { ...base, tenant: tenant("#1E3A8A"), themeStyle }));
    expect(tag).toContain("--background:#121212");
    expect(tag).toContain("--card:#1e1e1e");
    expect(tag).toContain("color-scheme:dark");
    expect(tag).toContain("data-sf-theme-root");
    // The theme's brand colour, not the profile colour.
    expect(tag).not.toContain("#1E3A8A");
  });
});

describe("storefront stylesheet hooks keep today's values as fallbacks", () => {
  const css = readFileSync("src/app/globals.css", "utf8");

  it("theme fonts fall back to today's stacks", () => {
    expect(css).toContain("var(--sf-font-sans, var(--font-space-grotesk), var(--font-plex-arabic), ui-sans-serif, system-ui, sans-serif)");
    expect(css).toContain("var(--sf-font-display, var(--font-bricolage), var(--font-space-grotesk), ui-sans-serif, sans-serif)");
    expect(css).toContain("var(--sf-font-display-rtl, var(--font-bricolage), var(--font-plex-arabic), ui-sans-serif, sans-serif)");
    expect(css).toContain("color: var(--sf-badge-soft-fg, #a2331c);");
  });

  it("theme font rules are scoped to the storefront surface", () => {
    for (const rule of css.match(/^[^\n{]*--sf-font[^\n]*$/gm) ?? []) {
      expect(rule).not.toMatch(/^\s*(:root|html|body)\s*[{,]/);
    }
    const selectors = css.match(/^([^{}\n]*)\{\s*\n\s*font-family: var\(--sf-font/gm) ?? [];
    expect(selectors.length).toBeGreaterThan(0);
    for (const s of selectors) expect(s).toContain('data-surface="storefront"');
  });

  it("primary calls to action take the theme's button shape, defaulting to today's pill", () => {
    for (const file of [
      "src/app/_components/storefront/CartBar.tsx",
      "src/app/_components/storefront/CartDrawer.tsx",
      "src/app/_components/storefront/ProductSheet.tsx",
      "src/app/_components/storefront/templates/shop/RetailProductSheet.tsx",
      "src/app/_components/storefront/QuickAddControl.tsx",
      "src/app/checkout/CheckoutForm.tsx",
    ]) {
      expect(readFileSync(file, "utf8"), file).toContain("rounded-[var(--sf-button-radius,9999px)]");
    }
  });
});
