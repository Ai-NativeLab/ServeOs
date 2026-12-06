import { test, expect } from "@playwright/test";

const ROOT = "http://localhost:3000";

// Requires: npx tsx scripts/seed-retail-showcase.ts (tenant "nobio", vertical retail)

// These two tests fetch the page with a spoofed Host, which carries none of
// the browser context's cookies. Without a language cookie a storefront
// renders in its store's default — Arabic — and every assertion below about
// English copy would be judging the wrong page (the "no search bar" one would
// pass on ANY Arabic page). So the shopper's English choice is stated by hand,
// and each test first proves it took effect.
const ENGLISH = { cookie: "serveos-locale=en" };

test("retail storefront renders the shop template", async ({ request }) => {
  const res = await request.get(ROOT, { headers: { host: "nobio.serveos.localhost", ...ENGLISH } });
  expect(res.status()).toBe(200);
  const html = await res.text();
  expect(html).toMatch(/<html[^>]*lang="en"/);
  expect(html).toContain("Nobio Hardware");
  expect(html).toContain("Soft-Close Hinge");
  expect(html).toMatch(/search products/i); // shop search bar (menu template has none)
  expect(html).toMatch(/out of stock/i); // seeded out-of-stock product visible but flagged
});

test("restaurant storefront still renders the menu template (no search bar)", async ({ request }) => {
  const res = await request.get(ROOT, { headers: { host: "roma.serveos.localhost", ...ENGLISH } });
  expect(res.status()).toBe(200);
  const html = await res.text();
  // It IS the English page, and it IS the menu template…
  expect(html).toMatch(/<html[^>]*lang="en"/);
  expect(html).toContain('aria-label="Add Garlic Bread to cart"');
  // …so the absence of the shop template's search bar means something.
  expect(html).not.toMatch(/search products/i);
  expect(html).not.toContain('type="search"');
});

test("the same storefront without a language cookie is the store's default, Arabic", async ({ request }) => {
  const res = await request.get(ROOT, { headers: { host: "nobio.serveos.localhost" } });
  const html = await res.text();
  expect(html).toMatch(/<html[^>]*lang="ar"[^>]*dir="rtl"/);
  expect(html).not.toMatch(/search products/i);
  expect(html).toContain("ابحث عن منتج");
});
