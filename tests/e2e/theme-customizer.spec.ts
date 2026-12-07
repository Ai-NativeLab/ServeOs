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
import { storefrontThemes, storefrontThemePreviewTokens } from "@/server/themes/schema";

loadEnv({ path: ".env.local" });

/**
 * #196/#197 — a merchant switches preset, adjusts the brand colour, sees the
 * REAL storefront change in the preview before publishing, publishes, and
 * reverts. The store is owned by this spec (idempotent) and its theme row is
 * cleared before each test, so each starts from the original look.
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
});

// Every test starts from the original look: no theme row, no preview links.
test.describe.configure({ mode: "serial" });
test.beforeEach(async () => {
  const tenant = (await getTenantBySlug(SLUG))!;
  await withTenant(tenant.id, async (tx) => {
    await tx.delete(storefrontThemes).where(eq(storefrontThemes.tenantId, tenant.id));
    await tx.delete(storefrontThemePreviewTokens).where(eq(storefrontThemePreviewTokens.tenantId, tenant.id));
  });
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

  // Publish asks first, listing what shoppers will see change against today.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const confirm = page.getByTestId("publish-confirm");
  await expect(confirm).toContainText("Page background: #fbf7f2 → #121212");
  await expect(confirm).toContainText("Button labels");
  // Cancelling publishes nothing.
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("theme-status")).toContainText("Not published");

  // Publish → the storefront and its other pages change, with no flash: the
  // first server response already carries the theme.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await page.getByTestId("publish-confirm").getByRole("button", { name: "Publish now" }).click();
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

test("Classic on a never-themed store says its button labels change, and Return to original look restores the pre-theme storefront", async ({ page, context }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/theme");
  // The starting draft is Classic, which does NOT render identically to today.
  await expect(page.getByTestId("theme-draft-status")).not.toContainText("Editing your current look");
  await expect(page.getByTestId("look-changes")).toContainText("Button labels: #ffffff → #1a0f0a");

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByTestId("publish-confirm")).toContainText("Button labels: #ffffff → #1a0f0a");
  await page.getByTestId("publish-confirm").getByRole("button", { name: "Publish now" }).click();
  await expect(page.getByTestId("theme-status")).toContainText("Live: Classic");
  // Now the draft is what shoppers see.
  await expect(page.getByTestId("theme-draft-status")).toContainText("Editing your current look");

  // Back to the pre-theme rendering, with the same confirmation.
  await page.getByRole("button", { name: "Return to original look" }).click();
  await expect(page.getByTestId("publish-confirm")).toContainText("Button labels: #1a0f0a → #ffffff");
  await page.getByTestId("publish-confirm").getByRole("button", { name: "Return to original look" }).click();
  await expect(page.getByTestId("theme-status")).toContainText("Not published");
  const shopper = await context.newPage();
  await shopper.goto(`${STORE}/`);
  expect(await shopper.locator("main[data-sf-theme-root]").getAttribute("style")).toBe("--primary:#F0522B;--primary-ink:#F0522B");
});

test("an expired preview says so in the customizer and refreshes, instead of showing the live theme", async ({ page }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/theme");
  const preview = page.frameLocator('[data-testid="theme-preview"]');
  await expect(preview.getByRole("status").first()).toContainText("Theme preview");

  // The link expires (the laptop slept, say), then the iframe navigates.
  const tenant = (await getTenantBySlug(SLUG))!;
  await withTenant(tenant.id, (tx) => tx.update(storefrontThemePreviewTokens).set({ expiresAt: new Date(Date.now() - 1000) }));
  const src = await page.getByTestId("theme-preview").getAttribute("src");
  await page.frame({ url: /themePreview=/ })!.goto(src!);

  await expect(page.getByTestId("preview-expired")).toContainText("Preview expired");
  await page.getByRole("button", { name: "Refresh preview" }).click();
  await expect(preview.getByRole("status").first()).toContainText("Theme preview");
  expect(await page.getByTestId("theme-preview").getAttribute("src")).not.toBe(src);
});
