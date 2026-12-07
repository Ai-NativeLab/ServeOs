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
import { createBranch, listBranches, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, listProducts, updateProduct } from "@/server/catalog/service";
import { setCatalogSlug } from "@/server/seo/slugs";

loadEnv({ path: ".env.local" });

/**
 * G2 in a real browser — the done-when: a product URL previews with its image
 * and price, and the store's sitemap lists every published product.
 *
 * Run with SUPABASE_URL set (any https origin): link previews only ever use an
 * image on our own storage, and this spec's product image is addressed there.
 * Nothing fetches it — the test reads the tags a chat unfurler would read.
 */
const SLUG = "seo-e2e";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const STORAGE = process.env.SUPABASE_URL ?? "";
const IMAGE = `${STORAGE}/storage/v1/object/public/media/${SLUG}/tawook.jpg`;

async function ensureStore() {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({ slug: SLUG, name: "Grill House", country: "EG", status: "active", vertical: "restaurant", tagline: "Charcoal grills" }).returning();
    await startTrial(tenant.id, "pro");
  }
  await db.update(tenants).set({ status: "active", defaultLocale: "en" }).where(eq(tenants.id, tenant.id));
  if ((await listBranches(tenant.id)).length === 0) {
    const branch = await createBranch(tenant.id, { name: "Main", address: "12 Tahrir St, Cairo" });
    await updateBranchOrdering(tenant.id, branch.id, { acceptingOrders: true, openingHours: [] });
    const grills = await createCategory(tenant.id, { nameEn: "Grills", nameAr: "مشويات" });
    const tawook = await createProduct(tenant.id, { nameEn: "Shish Tawook", nameAr: "شيش طاووق", descriptionEn: "Marinated chicken skewers", basePrice: "185", categoryId: grills.id, imageUrl: IMAGE });
    const kofta = await createProduct(tenant.id, { nameEn: "كفتة", nameAr: "كفتة", basePrice: "160", categoryId: grills.id });
    await createProduct(tenant.id, { nameEn: "Draft Dish", nameAr: "مسودة", basePrice: "1", categoryId: grills.id });
    for (const p of [tawook, kofta]) await updateProduct(tenant.id, p.id, { isPublished: true });
  }
  return tenant.id;
}

let tenantId = "";
test.beforeAll(async () => {
  test.skip(!STORAGE, "set SUPABASE_URL so link previews may use the product image");
  tenantId = await ensureStore();
});

const meta = (page: Page, attr: "property" | "name", key: string) =>
  page.locator(`meta[${attr}="${key}"]`).first().getAttribute("content");

test("a product URL previews with its image and price", async ({ page }) => {
  const res = await page.goto(`${STORE}/p/shish-tawook`);
  expect(res?.status()).toBe(200);
  expect(await meta(page, "property", "og:title")).toBe("Shish Tawook · Grill House");
  expect(await meta(page, "property", "og:image")).toBe(IMAGE);
  expect(await meta(page, "property", "product:price:amount")).toBe("185.00");
  expect(await meta(page, "property", "product:price:currency")).toBe("EGP");
  expect(await meta(page, "property", "og:description")).toMatch(/185/);
  expect(await meta(page, "name", "twitter:card")).toBe("summary_large_image");
  expect(await page.locator('link[rel="canonical"]').getAttribute("href")).toBe(`${STORE}/p/shish-tawook?lang=en`);
  expect(await page.locator('link[rel="alternate"][hreflang="ar"]').getAttribute("href")).toBe(`${STORE}/p/shish-tawook?lang=ar`);
  // x-default is the store language's (English here) canonical URL, never the bare entry URL.
  expect(await page.locator('link[rel="alternate"][hreflang="x-default"]').getAttribute("href")).toBe(`${STORE}/p/shish-tawook?lang=en`);

  const ld = await page.locator('script[type="application/ld+json"]').allTextContents();
  const product = ld.map((t) => JSON.parse(t)).find((d) => d["@type"] === "Product");
  expect(product).toMatchObject({ name: "Shish Tawook", offers: { price: "185.00", priceCurrency: "EGP", availability: "https://schema.org/InStock" } });
  expect(ld.map((t) => JSON.parse(t)["@type"])).toContain("BreadcrumbList");

  // The shopper sees the product itself, its sheet open.
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("Shish Tawook");
});

test("the Arabic variant is reachable without a cookie and canonicalises to itself", async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto(`${STORE}/p/shish-tawook?lang=ar`);
  expect(await page.locator("html").getAttribute("lang")).toBe("ar");
  expect(await meta(page, "property", "og:title")).toBe("شيش طاووق · Grill House");
  expect(await page.locator('link[rel="canonical"]').getAttribute("href")).toBe(`${STORE}/p/shish-tawook?lang=ar`);
  await context.close();
});

test("the sitemap lists every published product, and only published ones, as canonical URLs", async ({ page }) => {
  const res = await page.goto(`${STORE}/sitemap.xml`);
  const xml = (await res?.text()) ?? "";
  // Exactly the canonical URLs: each page once per language.
  for (const lang of ["ar", "en"]) {
    expect(xml).toContain(`<loc>${STORE}/p/shish-tawook?lang=${lang}</loc>`);
    expect(xml).toContain(`<loc>${STORE}/p/kfta?lang=${lang}</loc>`);
    expect(xml).toContain(`<loc>${STORE}/c/grills?lang=${lang}</loc>`);
  }
  expect(xml).not.toContain(`<loc>${STORE}/p/shish-tawook</loc>`);
  expect(xml).not.toContain("draft-dish");
  expect(xml).toContain(`hreflang="ar" href="${STORE}/p/shish-tawook?lang=ar"`);
  expect(xml).toContain(`hreflang="x-default" href="${STORE}/p/shish-tawook?lang=en"`);
  const published = (await listProducts(tenantId)).filter((p) => p.isPublished && !p.requiresPrescription);
  expect((xml.match(/<loc>[^<]*\/p\//g) ?? []).length).toBe(published.length * 2);

  const robots = await (await page.goto(`${STORE}/robots.txt`))?.text();
  expect(robots).toContain("Disallow: /checkout");
  expect(robots).toContain(`Sitemap: ${STORE}/sitemap.xml`);
});

test("old links land on the product's current URL", async ({ page }) => {
  const [tawook] = (await listProducts(tenantId)).filter((p) => p.nameEn === "Shish Tawook");
  const legacy = await page.goto(`${STORE}/?product=${tawook.id}&lang=ar&utm_source=wa&junk=1`);
  // The language and campaign parameters survive; anything else is dropped.
  expect(page.url()).toBe(`${STORE}/p/shish-tawook?lang=ar&utm_source=wa`);
  expect(legacy?.request().redirectedFrom()?.url()).toBe(`${STORE}/?product=${tawook.id}&lang=ar&utm_source=wa&junk=1`);

  // An unpublished product's id does not reveal its slug.
  const [draft] = (await listProducts(tenantId)).filter((p) => p.nameEn === "Draft Dish");
  await page.goto(`${STORE}/?product=${draft.id}`);
  expect(page.url()).toBe(`${STORE}/?product=${draft.id}`);

  await setCatalogSlug(tenantId, "product", tawook.id, "chicken-tawook");
  try {
    await page.goto(`${STORE}/p/shish-tawook?lang=en`);
    expect(page.url()).toBe(`${STORE}/p/chicken-tawook?lang=en`);
  } finally {
    await setCatalogSlug(tenantId, "product", tawook.id, "shish-tawook");
  }
});

test("checkout says noindex", async ({ page }) => {
  await page.goto(`${STORE}/checkout`);
  expect(await meta(page, "name", "robots")).toBe("noindex, nofollow");
});
