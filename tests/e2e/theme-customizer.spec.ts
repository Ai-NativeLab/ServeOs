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
import { createBranch, listBranches } from "@/server/branches/service";
import { storefrontThemes } from "@/server/themes/schema";

loadEnv({ path: ".env.local" });

/**
 * #196/#197 — a merchant switches preset, adjusts the brand colour, sees the
 * REAL storefront change in the preview before publishing, publishes, and
 * reverts. The store is owned by this spec (idempotent) and its theme row is
 * cleared before each run, so it always starts from the original look.
 */
const SLUG = "theme-e2e";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const EMAIL = "owner@theme-e2e.test";
const PASSWORD = "theme1234";

const PAPER = "rgb(251, 247, 242)"; // globals.css --background, the pre-theme look
const ONYX = "rgb(18, 18, 18)"; // Dark Luxe

test.beforeAll(async () => {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({
      slug: SLUG, name: "Theme Bistro", country: "EG", status: "active", vertical: "restaurant", defaultLocale: "en",
    }).returning();
    await startTrial(tenant.id, "pro");
  }
  const [existing] = await db.select().from(users).where(and(eq(users.tenantId, tenant.id), eq(users.email, EMAIL))).limit(1);
  if (!existing) {
    const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Theme Owner", email: EMAIL, passwordHash: await hashPassword(PASSWORD) }).returning();
    const role = await getOrCreateRole(db, tenant.id, "owner", "Owner");
    await db.insert(userRoles).values({ userId: user.id, roleId: role.id });
  }
  if ((await listBranches(tenant.id)).length === 0) await createBranch(tenant.id, { name: "Main" });
  await withTenant(tenant.id, (tx) => tx.delete(storefrontThemes).where(eq(storefrontThemes.tenantId, tenant.id)));
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill(EMAIL);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

const background = (page: Page, selector = "main[data-sf-theme-root]") =>
  page.locator(selector).first().evaluate((el) => getComputedStyle(el).backgroundColor);

test("a merchant previews a preset and a colour on the real storefront, publishes, and reverts", async ({ page, context }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/theme");
  await expect(page.getByTestId("theme-status")).toContainText("Not published");

  // The preview is the store's own storefront, in an iframe, with the banner.
  const preview = page.frameLocator('[data-testid="theme-preview"]');
  await expect(preview.getByRole("status")).toContainText("Theme preview");
  await expect.poll(() => preview.locator("main[data-sf-theme-root]").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(PAPER);

  // Switch preset: the preview changes live, before anything is saved.
  await page.getByRole("button", { name: "Dark Luxe" }).click();
  await expect.poll(() => preview.locator("main[data-sf-theme-root]").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(ONYX);

  // Adjust the brand colour (free on every plan): the preview follows.
  await page.locator("#theme-primary").fill("#b8860b");
  await expect.poll(() => preview.locator("main[data-sf-theme-root]").evaluate((el) => el.style.getPropertyValue("--primary"))).toBe("#b8860b");

  // Shoppers still see the original look.
  const shopper = await context.newPage();
  await shopper.goto(`${STORE}/`);
  expect(await background(shopper)).toBe(PAPER);

  // Publish → the storefront and its other pages change, with no flash: the
  // first server response already carries the theme.
  await page.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByTestId("theme-status")).toContainText("Live: Dark Luxe");
  const response = await shopper.request.get(`${STORE}/`);
  expect(await response.text()).toContain("--background:#121212");
  await shopper.reload();
  expect(await background(shopper)).toBe(ONYX);
  expect(await background(shopper, "body")).toBe(ONYX);
  expect(await shopper.locator("main[data-sf-theme-root]").evaluate((el) => el.style.getPropertyValue("--primary"))).toBe("#b8860b");

  // Right-to-left: the same theme, Arabic type.
  await context.addCookies([{ name: "serveos-locale", value: "ar", domain: ".serveos.localhost", path: "/" }]);
  await shopper.reload();
  await expect(shopper.locator("html")).toHaveAttribute("dir", "rtl");
  expect(await background(shopper)).toBe(ONYX);
  expect(await shopper.locator("body").evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/Naskh/i);
  await context.addCookies([{ name: "serveos-locale", value: "en", domain: ".serveos.localhost", path: "/" }]);

  // Revert → the original look again.
  await page.getByRole("button", { name: /Revert to your original look/ }).click();
  await expect(page.getByTestId("theme-status")).toContainText("Not published");
  await shopper.reload();
  expect(await background(shopper)).toBe(PAPER);
});
