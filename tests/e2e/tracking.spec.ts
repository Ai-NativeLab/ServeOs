import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts (Playwright resolves the
// "@/*" alias only for statically imported modules).
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, listBranches, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { orders } from "@/server/ordering/schema";
import { orderAttribution, trackingSettings } from "@/server/tracking/schema";

loadEnv({ path: ".env.local" });

/**
 * G1 in a real browser: the consent notice gates every vendor script, the
 * shopper's choice is remembered, and an accepted purchase reaches the Meta
 * pixel exactly once with the id the server relay also uses. The Meta script
 * is served by the test (page.route) — nothing reaches facebook.net.
 *
 * The store has a pixel id but NO server token, so no server-side relay is
 * queued from this spec; the relay is covered against a fake provider in
 * src/server/tracking/done-when.test.ts.
 */
const SLUG = "track-e2e";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const PIXEL = "123456789012345";

/** Stands in for fbevents.js: records every call the page's queue held and makes. */
const FAKE_FBEVENTS = `
  window.__fbqCalls = window.__fbqCalls || [];
  (function () {
    var f = window.fbq;
    if (!f) return;
    var q = f.queue || [];
    f.callMethod = function () { window.__fbqCalls.push(Array.prototype.slice.call(arguments)); };
    for (var i = 0; i < q.length; i++) window.__fbqCalls.push(Array.prototype.slice.call(q[i]));
    f.queue = [];
  })();
`;

async function ensureStore() {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({ slug: SLUG, name: "Track Kitchen", country: "EG", status: "active", vertical: "restaurant" }).returning();
    await startTrial(tenant.id, "pro");
  }
  await db.update(tenants).set({ status: "active", defaultLocale: "en" }).where(eq(tenants.id, tenant.id));
  if ((await listBranches(tenant.id)).length === 0) {
    const branch = await createBranch(tenant.id, { name: "Main" });
    await updateBranchOrdering(tenant.id, branch.id, { acceptingOrders: true, openingHours: [] });
    const cat = await createCategory(tenant.id, { nameEn: "Mains", nameAr: "أطباق" });
    const p = await createProduct(tenant.id, { nameEn: "Koshary", nameAr: "كشري", basePrice: "50", categoryId: cat.id });
    await updateProduct(tenant.id, p.id, { isPublished: true });
  }
  await withTenant(tenant.id, async (tx) => {
    await tx.delete(trackingSettings).where(eq(trackingSettings.tenantId, tenant!.id));
    await tx.insert(trackingSettings).values({ tenantId: tenant!.id, metaPixelId: PIXEL });
  });
  return tenant.id;
}

let tenantId = "";
test.beforeAll(async () => {
  tenantId = await ensureStore();
});

function watchMeta(page: Page) {
  const requests: string[] = [];
  page.on("request", (r) => {
    const host = new URL(r.url()).hostname;
    if (host === "facebook.com" || host.endsWith(".facebook.com") || host.endsWith(".facebook.net")) requests.push(r.url());
  });
  return requests;
}

async function fakeMeta(page: Page) {
  await page.route("https://connect.facebook.net/**", (route) =>
    route.fulfill({ status: 200, contentType: "application/javascript", body: FAKE_FBEVENTS }));
}

test("no vendor script loads until the shopper accepts, and a decline is remembered", async ({ page }) => {
  const metaRequests = watchMeta(page);
  await fakeMeta(page);
  await page.goto(`${STORE}/`);
  const notice = page.getByTestId("consent-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Nothing is shared unless you accept");
  expect(await page.evaluate(() => typeof (window as unknown as { fbq?: unknown }).fbq)).toBe("undefined");

  await notice.getByRole("button", { name: "Decline" }).click();
  await expect(notice).toBeHidden();
  await page.reload();
  await page.getByRole("button", { name: "Add Koshary to cart" }).click();
  await expect(page.getByTestId("consent-notice")).toHaveCount(0);
  expect(metaRequests).toEqual([]);
  expect(await page.evaluate(() => typeof (window as unknown as { fbq?: unknown }).fbq)).toBe("undefined");
});

test("the Arabic storefront asks in Arabic", async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto(`${STORE}/`);
  await page.evaluate(() => { document.cookie = "serveos-locale=ar; path=/"; });
  await page.reload();
  await expect(page.getByTestId("consent-notice")).toContainText("ملفات تعريف الارتباط");
  await expect(page.getByRole("button", { name: "موافق" })).toBeVisible();
  await context.close();
});

test("after acceptance a purchase reaches the pixel once, with the order's event id, and the order keeps its campaign", async ({ page }) => {
  const metaRequests = watchMeta(page);
  await fakeMeta(page);
  await page.goto(`${STORE}/?utm_source=facebook&utm_medium=paid&utm_campaign=e2e-eid&fbclid=IwAR_e2e`);
  await page.getByTestId("consent-notice").getByRole("button", { name: "Accept" }).click();
  await expect(page.getByTestId("consent-notice")).toBeHidden();
  await expect.poll(() => metaRequests.length).toBeGreaterThan(0);
  expect(metaRequests[0]).toBe("https://connect.facebook.net/en_US/fbevents.js");

  await page.getByRole("button", { name: "Add Koshary to cart" }).click();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __fbqCalls: unknown[][] }).__fbqCalls.map((c) => c[1]))).toEqual(
    expect.arrayContaining(["PageView", "AddToCart"]),
  );

  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  await page.getByRole("button", { name: "Pickup" }).click();
  await page.getByPlaceholder("Name").fill("Tracking Shopper");
  await page.getByLabel(/Phone/).fill("01000000000");
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });

  const token = new URL(page.url()).pathname.split("/").pop()!;
  const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.statusToken, token)));
  const purchases = () => page.evaluate(() =>
    (window as unknown as { __fbqCalls?: unknown[][] }).__fbqCalls?.filter((c) => c[1] === "Purchase") ?? []);
  await expect.poll(async () => (await purchases()).length).toBe(1);
  const [purchase] = await purchases();
  expect(purchase[3]).toEqual({ eventID: `purchase-${order.id}` });
  expect(purchase[2]).toMatchObject({ currency: "EGP", value: Number(order.total) });

  // A reload of the confirmation page does not report the purchase again.
  await page.reload();
  await expect.poll(async () => page.evaluate(() => (window as unknown as { __fbqCalls?: unknown[][] }).__fbqCalls?.length ?? 0)).toBeGreaterThan(0);
  expect(await purchases()).toHaveLength(0);

  const [attr] = await withTenant(tenantId, (tx) => tx.select().from(orderAttribution).where(eq(orderAttribution.orderId, order.id)));
  expect(attr).toMatchObject({ source: "facebook", utmCampaign: "e2e-eid", fbclid: "IwAR_e2e", adConsent: true });
  // The first-party visitor id (D16) is kept with the attribution.
  expect(attr.visitorId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("the footer link withdraws consent: vendor cookies go and the next page loads no pixel", async ({ page, context }) => {
  const metaRequests = watchMeta(page);
  await fakeMeta(page);
  await page.goto(`${STORE}/`);
  await page.getByTestId("consent-notice").getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => metaRequests.length).toBeGreaterThan(0);
  // What Meta's script would have set on the store's host.
  await page.evaluate(() => { document.cookie = "_fbp=fb.1.1700000000000.42; path=/"; });

  await page.getByTestId("consent-choices").click();
  await page.getByTestId("consent-notice").getByRole("button", { name: "Decline" }).click();
  await page.waitForLoadState("load");
  await expect(page.getByTestId("consent-notice")).toHaveCount(0);
  await expect(page.getByTestId("consent-choices")).toBeVisible();

  const cookies = await context.cookies(STORE);
  expect(cookies.find((c) => c.name === "_fbp")).toBeUndefined();
  expect(cookies.find((c) => c.name === "serveos_consent")?.value).toBe("denied");
  expect(await page.evaluate(() => typeof (window as unknown as { fbq?: unknown }).fbq)).toBe("undefined");

  const before = metaRequests.length;
  await page.reload();
  await page.getByRole("button", { name: "Add Koshary to cart" }).click();
  expect(metaRequests.length).toBe(before);
});

test("GA4 loads through gtag.js, is configured with its measurement id, and gets a page view", async ({ page }) => {
  const GA_SLUG = "track-ga4-e2e";
  let tenant = await getTenantBySlug(GA_SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({ slug: GA_SLUG, name: "GA Kitchen", country: "EG", status: "active", vertical: "restaurant", defaultLocale: "en" }).returning();
    await startTrial(tenant.id, "pro");
  }
  await withTenant(tenant.id, async (tx) => {
    await tx.delete(trackingSettings).where(eq(trackingSettings.tenantId, tenant!.id));
    await tx.insert(trackingSettings).values({ tenantId: tenant!.id, ga4MeasurementId: "G-E2ETEST1" });
  });
  const google: string[] = [];
  await page.route("https://www.googletagmanager.com/**", (route) => {
    google.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
  });
  await page.goto(`http://${GA_SLUG}.serveos.localhost:3000/`);
  await page.getByTestId("consent-notice").getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => google).toEqual(["https://www.googletagmanager.com/gtag/js?id=G-E2ETEST1"]);
  const layer = await page.evaluate(() =>
    ((window as unknown as { dataLayer: ArrayLike<unknown>[] }).dataLayer).map((a) => Array.from(a)));
  expect(layer).toContainEqual(["config", "G-E2ETEST1", { send_page_view: false }]);
  expect(layer.find((e) => e[0] === "event" && e[1] === "page_view")?.[2]).toMatchObject({
    page_location: `http://${GA_SLUG}.serveos.localhost:3000/`,
  });
});
