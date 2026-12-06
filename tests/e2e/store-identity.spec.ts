import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts (Playwright resolves the
// "@/*" alias only for statically imported modules).
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";

loadEnv({ path: ".env.local" });

/**
 * R5 — store identity, as a real browser sees it.
 *
 * Two stores owned by this spec (created through the tenants table, left in
 * place between runs): one with a logo and a pale brand colour, one with
 * neither.
 */
const BRANDED = "brand-e2e";
const PLAIN = "plain-e2e";
// Served by the app itself, so the browser can actually load it as an icon.
const LOGO = "http://localhost:3000/icons/icon-192.png";
const PALE = "#FDE047";

async function ensureStore(slug: string, values: { name: string; logoUrl: string | null; primaryColor: string; tagline: string }) {
  let tenant = await getTenantBySlug(slug);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({ slug, country: "EG", status: "active", vertical: "restaurant", ...values }).returning();
    await startTrial(tenant.id, "pro");
  }
  await db.update(tenants).set({ status: "active", ...values }).where(eq(tenants.id, tenant.id));
}

test.beforeAll(async () => {
  await ensureStore(BRANDED, { name: "Sunny Bakery", logoUrl: LOGO, primaryColor: PALE, tagline: "Fresh every morning" });
  await ensureStore(PLAIN, { name: "Plain Kitchen", logoUrl: null, primaryColor: "#0F172A", tagline: "Home cooking" });
});

/** Every icon-ish <link> the document ended up with, in order. */
async function iconLinks(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"], link[rel="apple-touch-icon"]')]
      .map((l) => ({ rel: l.rel, href: l.getAttribute("href") ?? "" })),
  );
}

test("a store with a logo shows ONLY its logo as the tab and home-screen icon", async ({ page }) => {
  await page.goto(`http://${BRANDED}.serveos.localhost:3000/`);
  await expect(page).toHaveTitle("Sunny Bakery");

  const links = await iconLinks(page);
  expect(links.length).toBeGreaterThanOrEqual(2);
  // Not "the logo is among the icons" — a browser picks between candidates by
  // its own rules, so the logo only reliably wins when it is the only one.
  for (const link of links) expect(link.href, JSON.stringify(links)).toBe(LOGO);
  expect(links.some((l) => l.rel.split(" ").includes("icon"))).toBe(true);
  expect(links.some((l) => l.rel === "apple-touch-icon")).toBe(true);
  expect(links.map((l) => l.href).join(" ")).not.toMatch(/favicon\.ico|icon\.svg|apple-icon/);

  await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", "Fresh every morning");
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", "Sunny Bakery");
});

test("a store without a logo, and the dashboard, keep the platform icons", async ({ page }) => {
  const platform = async () => {
    const hrefs = (await iconLinks(page)).map((l) => l.href.split("?")[0]);
    expect(hrefs).toEqual(["/favicon.ico", "/icon.svg", "/apple-icon"]);
  };

  await page.goto(`http://${PLAIN}.serveos.localhost:3000/`);
  await expect(page).toHaveTitle("Plain Kitchen");
  await platform();

  await page.goto("http://app.serveos.localhost:3000/login");
  await expect(page).toHaveTitle("ServeOS");
  await platform();

  // The icon is still served at the URL browsers ask for unprompted.
  const res = await page.request.get("http://app.serveos.localhost:3000/favicon.ico");
  expect(res.status()).toBe(200);
});

test("a pale brand colour fills buttons as chosen but is darkened where it is text", async ({ page }) => {
  await page.goto(`http://${BRANDED}.serveos.localhost:3000/`);

  const seen = await page.evaluate(() => {
    const luminance = (rgb: string) => {
      const [r, g, b] = rgb.match(/[\d.]+/g)!.slice(0, 3).map((v) => {
        const c = Number(v) / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const main = document.querySelector("main")!;
    const heading = main.querySelector("h2")!; // the menu heading: brand-coloured text
    const page = getComputedStyle(main).backgroundColor;
    return {
      primary: getComputedStyle(main).getPropertyValue("--primary").trim(),
      headingContrast: contrast(getComputedStyle(heading).color, page),
      rawContrast: contrast("rgb(253, 224, 71)", page),
    };
  });

  expect(seen.primary.toLowerCase()).toBe(PALE.toLowerCase());
  expect(seen.rawContrast).toBeLessThan(2);          // the raw colour would be unreadable…
  expect(seen.headingContrast).toBeGreaterThanOrEqual(4.5); // …the heading is not.
});
