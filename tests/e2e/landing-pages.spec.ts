import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts (Playwright resolves the
// "@/*" alias only for statically imported modules).
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, userRoles } from "@/server/auth/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { hashPassword } from "@/server/auth/password";
import { getOrCreateRole } from "@/server/auth/roles";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch, listBranches, updateBranchOrdering } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct, listProducts } from "@/server/catalog/service";
import { landingPages } from "@/server/landing/schema";
import { orders } from "@/server/ordering/schema";

loadEnv({ path: ".env.local" });

/**
 * #239 — done when a shopper orders a product from its landing page without
 * leaving that page. The store is owned by this spec (idempotent); its
 * landing pages are cleared before each run.
 */
const SLUG = "landing-e2e";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const EMAIL = "owner@landing-e2e.test";
const PASSWORD = "landing1234";

test.beforeAll(async () => {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({
      slug: SLUG, name: "Clay Studio", country: "EG", status: "active", vertical: "retail", defaultLocale: "en",
    }).returning();
    await startTrial(tenant.id, "pro");
  }
  const [existing] = await db.select().from(users).where(and(eq(users.tenantId, tenant.id), eq(users.email, EMAIL))).limit(1);
  if (!existing) {
    const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Clay Owner", email: EMAIL, passwordHash: await hashPassword(PASSWORD) }).returning();
    const role = await getOrCreateRole(db, tenant.id, "owner", "Owner");
    await db.insert(userRoles).values({ userId: user.id, roleId: role.id });
  }
  if ((await listBranches(tenant.id)).length === 0) {
    const branch = await createBranch(tenant.id, { name: "Studio" });
    // No schedule = always open, so the run does not depend on the clock.
    await updateBranchOrdering(tenant.id, branch.id, { acceptingOrders: true, openingHours: [] });
  }
  if ((await listProducts(tenant.id)).length === 0) {
    const cat = await createCategory(tenant.id, { nameEn: "Mugs", nameAr: "أكواب" });
    const mug = await createProduct(tenant.id, { categoryId: cat.id, nameEn: "Clay mug", nameAr: "كوب فخار", basePrice: "150" });
    await updateProduct(tenant.id, mug.id, { isPublished: true });
  }
  await withTenant(tenant.id, (tx) => tx.delete(landingPages).where(eq(landingPages.tenantId, tenant.id)));
});

test.describe.configure({ mode: "serial" });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill(EMAIL);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test("a merchant creates a landing page from a product, edits a block with preview, and publishes it", async ({ page }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/landing");
  await page.locator("#landing-product").selectOption({ label: "Clay mug" });
  await expect(page.locator("#landing-slug")).toHaveValue("clay-mug");
  await page.getByRole("button", { name: "Create landing page" }).click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/landing\/[0-9a-f-]{36}$/);

  // Edit the benefits block; the preview is the real /lp page on the store host.
  await page.getByTestId("section-list").locator('li[data-section-type="benefits"] button').first().click();
  await page.getByRole("button", { name: "Add a benefit" }).click();
  await page.getByLabel("Benefit 1 (English)").fill("Hand-thrown in Fustat");
  await page.getByRole("button", { name: "Save draft" }).click();
  const preview = page.frameLocator('[data-testid="page-preview"]');
  await expect(preview.getByText("Hand-thrown in Fustat")).toBeVisible();

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByTestId("publish-confirm").getByTestId("after-list")).toContainText("Order form");
  await page.getByTestId("publish-confirm").getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Published — shoppers see it now.")).toBeVisible();
});

test("a shopper orders the product from its landing page without leaving it", async ({ browser }) => {
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const shopper = await phone.newPage();
  await shopper.goto(`${STORE}/lp/clay-mug`);
  await expect(shopper.getByRole("heading", { level: 1 })).toHaveText("Clay mug");
  await expect(shopper.getByText("Hand-thrown in Fustat")).toBeVisible();

  // The fixed buy button on phones jumps to the inline order form.
  const bar = shopper.getByTestId("buy-bar");
  await expect(bar).toBeVisible();
  await bar.getByRole("link").click();
  await expect(shopper).toHaveURL(/#order$/);

  await shopper.getByRole("button", { name: "Increase quantity" }).click();
  await expect(shopper.getByTestId("landing-quantity")).toHaveText("2");
  await shopper.getByRole("button", { name: "pickup" }).click();
  await shopper.locator("#co-name").fill("Mona");
  await shopper.locator("#co-phone").fill("01012345678");
  await shopper.getByRole("button", { name: /Place order/ }).click();

  const placed = shopper.getByTestId("landing-order-placed");
  await expect(placed).toBeVisible();
  await expect(placed).toContainText(/Order #\d+ placed/);
  // Still on the landing page.
  expect(new URL(shopper.url()).pathname).toBe("/lp/clay-mug");

  // The order went through placeOrder, attributed to this landing page.
  const tenant = (await getTenantBySlug(SLUG))!;
  const [lp] = await withTenant(tenant.id, (tx) => tx.select().from(landingPages).where(eq(landingPages.slug, "clay-mug")));
  const attributed = await withTenant(tenant.id, (tx) => tx.select().from(orders).where(eq(orders.landingPageId, lp.id)));
  expect(attributed).toHaveLength(1);
  expect(attributed[0].customerName).toBe("Mona");
  await phone.close();
});

test("the dashboard counts the landing page's views and orders", async ({ page }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/landing");
  await expect(page.getByTestId("landing-orders-clay-mug")).toHaveText("1 order");
  await expect(page.getByTestId("landing-views-clay-mug")).toHaveText(/^[1-9]\d* views?$/);
});
