import { describe, it, expect } from "vitest";
import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { RestaurantStorefront } from "./RestaurantStorefront";
import { PharmacyStorefront } from "./PharmacyStorefront";
import { VERTICAL_ACCENTS } from "@/server/verticals";
import { DEFAULT_PRIMARY_COLOR } from "@/lib/brand-color";

const base = {
  banners: [], menu: { categories: [] }, branches: [], branchSummaries: [], activeBranch: null,
  openState: null, paused: false, orderingEnabled: true, slug: "roma", popularIds: [], whatsappNumber: null,
};
const tenant = (primaryColor: string) => ({
  name: "Roma", logoUrl: null, coverImageUrl: null, tagline: null, cuisine: null, currency: "EGP", primaryColor,
});

function mainStyle(el: React.ReactElement): string {
  const html = renderToStaticMarkup(el);
  return /<main[^>]*style="([^"]*)"/.exec(html)?.[1] ?? "";
}

describe("storefront accent", () => {
  it("renders the store in the merchant's colour with a readable foreground", () => {
    const style = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant("#1E3A8A") }));
    expect(style).toContain("--primary:#1E3A8A");
    expect(style).toContain("--primary-foreground:#ffffff");
    expect(style).toContain("--ring:#1E3A8A");
    expect(style).toContain("--primary-ink:#1E3A8A");
  });

  it("gives a pale merchant colour a darker shade for text and focus rings, keeping fills raw", () => {
    const style = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant("#FDE047") }));
    expect(style).toContain("--primary:#FDE047");
    const ink = /--primary-ink:(#[0-9a-f]{6})/.exec(style)?.[1];
    expect(ink).toBeDefined();
    expect(ink).not.toBe("#fde047");
    expect(style).toContain(`--ring:${ink}`);
  });

  it("draws brand-coloured text, borders and rings with the readable shade, never the raw fill colour", () => {
    // Every storefront file: `text-primary`, `border-primary` and `ring-primary`
    // paint the brand colour straight onto the page background.
    const offenders: string[] = [];
    const roots = ["src/app/_components", "src/app/checkout", "src/app/order", "src/app/account", "src/app/page.tsx"];
    const walk = (p: string) => {
      if (statSync(p).isDirectory()) return readdirSync(p).forEach((f) => walk(path.join(p, f)));
      if (!/\.tsx$/.test(p)) return;
      const hits = readFileSync(p, "utf8").match(/(?<![\w-])(?:text|border|ring)-primary(?![\w-])/g);
      if (hits) offenders.push(`${p}: ${[...new Set(hits)].join(", ")}`);
    };
    roots.forEach(walk);
    expect(offenders).toEqual([]);
  });

  it("puts dark text on a light merchant colour", () => {
    const style = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant("#FDE047") }));
    expect(style).toContain("--primary-foreground:#1a0f0a");
  });

  it("falls back to the vertical accent while the colour is the default", () => {
    const restaurant = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant(DEFAULT_PRIMARY_COLOR) }));
    expect(restaurant).toContain(`--primary:${VERTICAL_ACCENTS.restaurant}`);
    expect(restaurant).not.toContain("--primary-foreground");
    // Unchanged look: on the fallback, text uses the accent itself.
    expect(restaurant).toContain(`--primary-ink:${VERTICAL_ACCENTS.restaurant}`);
    const pharmacy = mainStyle(React.createElement(PharmacyStorefront, { ...base, tenant: tenant(DEFAULT_PRIMARY_COLOR) }));
    expect(pharmacy).toContain(`--primary:${VERTICAL_ACCENTS.pharmacy}`);
  });
});
