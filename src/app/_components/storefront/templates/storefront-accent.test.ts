import { describe, it, expect } from "vitest";
import React from "react";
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
  });

  it("puts dark text on a light merchant colour", () => {
    const style = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant("#FDE047") }));
    expect(style).toContain("--primary-foreground:#1a0f0a");
  });

  it("falls back to the vertical accent while the colour is the default", () => {
    const restaurant = mainStyle(React.createElement(RestaurantStorefront, { ...base, tenant: tenant(DEFAULT_PRIMARY_COLOR) }));
    expect(restaurant).toContain(`--primary:${VERTICAL_ACCENTS.restaurant}`);
    expect(restaurant).not.toContain("--primary-foreground");
    const pharmacy = mainStyle(React.createElement(PharmacyStorefront, { ...base, tenant: tenant(DEFAULT_PRIMARY_COLOR) }));
    expect(pharmacy).toContain(`--primary:${VERTICAL_ACCENTS.pharmacy}`);
  });
});
