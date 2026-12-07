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
import { storefrontPages } from "@/server/pages/schema";

loadEnv({ path: ".env.local" });

/**
 * #238 — done when a merchant rearranges the home page and publishes a
 * returns policy page. The store is owned by this spec (idempotent) and its
 * pages are cleared before each test, so each starts from the original home.
 */
const SLUG = "pages-e2e";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const EMAIL = "owner@pages-e2e.test";
const PASSWORD = "pages1234";

test.beforeAll(async () => {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({
      slug: SLUG, name: "Pages Bistro", country: "EG", status: "active", vertical: "restaurant", defaultLocale: "en",
    }).returning();
    await startTrial(tenant.id, "pro");
  }
  const [existing] = await db.select().from(users).where(and(eq(users.tenantId, tenant.id), eq(users.email, EMAIL))).limit(1);
  if (!existing) {
    const [user] = await db.insert(users).values({ tenantId: tenant.id, name: "Pages Owner", email: EMAIL, passwordHash: await hashPassword(PASSWORD) }).returning();
    const role = await getOrCreateRole(db, tenant.id, "owner", "Owner");
    await db.insert(userRoles).values({ userId: user.id, roleId: role.id });
  }
  if ((await listBranches(tenant.id)).length === 0) await createBranch(tenant.id, { name: "Main", address: "12 Nile St" });
});

test.describe.configure({ mode: "serial" });
test.beforeEach(async () => {
  const tenant = (await getTenantBySlug(SLUG))!;
  await withTenant(tenant.id, (tx) => tx.delete(storefrontPages).where(eq(storefrontPages.tenantId, tenant.id)));
});

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill(EMAIL);
  await page.locator('input[name="password"]').fill(PASSWORD);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

const sectionOrder = (page: Page) =>
  page.locator("main [data-section-type]").evaluateAll((els) => els.map((e) => e.getAttribute("data-section-type")));

test("a merchant rearranges the home page with the keyboard, previews it, and publishes it", async ({ page, context }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/pages");
  await page.getByTestId("open-page-home").click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/pages\/[0-9a-f-]{36}$/);

  // Add a questions section, fill it in, then move it to the top with Alt+↑.
  await page.locator("#add-section").selectOption("faq");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: "Add a question" }).click();
  await page.getByLabel("Question (English)").fill("Do you deliver?");
  await page.getByLabel("Answer (English)").fill("Every day until 11pm.");
  const list = page.getByTestId("section-list");
  const faqRow = list.locator('li[data-section-type="faq"]');
  await faqRow.focus();
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowUp");
  await expect(faqRow).toBeFocused();
  await expect(list.locator("li").first()).toHaveAttribute("data-section-type", "faq");
  await expect(page.getByText("Questions and answers moved to position 1 of 3")).toBeAttached();

  // Saved draft → the real storefront in the preview shows it; shoppers do not.
  await page.getByRole("button", { name: "Save draft" }).click();
  const preview = page.frameLocator('[data-testid="page-preview"]');
  await expect(preview.getByRole("status")).toContainText("Page preview");
  await expect.poll(() => preview.locator("main [data-section-type]").first().getAttribute("data-section-type")).toBe("faq");
  const shopper = await context.newPage();
  await shopper.goto(`${STORE}/`);
  expect(await shopper.locator("main [data-section-type]").count()).toBe(0);

  // Publish asks first with a before/after summary.
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const confirm = page.getByTestId("publish-confirm");
  await expect(confirm.getByTestId("after-list")).toContainText("Questions and answers");
  await expect(confirm).toContainText("Your original home page");
  await confirm.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Published — shoppers see it now.")).toBeVisible();

  await shopper.reload();
  // The store has no banners, so the banners section renders nothing.
  expect(await sectionOrder(shopper)).toEqual(["faq", "catalog"]);
  await expect(shopper.getByText("Do you deliver?")).toBeVisible();
});

test("a merchant publishes a returns policy page, linked in the footer", async ({ page, context }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/pages");
  await page.getByTestId("open-page-returns").click();
  await expect(page).toHaveURL(/\/dashboard\/settings\/pages\/[0-9a-f-]{36}$/);
  await expect(page.locator("#page-title-en")).toHaveValue("Returns policy");
  await page.getByLabel("Text (English)").fill("Return any unopened item within 14 days.");
  await page.getByLabel("Text (Arabic)").fill("يمكنك إرجاع أي منتج غير مفتوح خلال ١٤ يوماً.");

  const shopper = await context.newPage();
  expect((await shopper.goto(`${STORE}/pages/returns`))?.status()).toBe(404);

  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await page.getByTestId("publish-confirm").getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("Published — shoppers see it now.")).toBeVisible();

  expect((await shopper.goto(`${STORE}/pages/returns`))?.status()).toBe(200);
  await expect(shopper.getByRole("heading", { level: 1 })).toHaveText("Returns policy");
  await expect(shopper.getByText("Return any unopened item within 14 days.")).toBeVisible();
  await shopper.goto(`${STORE}/`);
  await shopper.getByRole("navigation", { name: "Store information" }).getByRole("link", { name: "Returns policy" }).click();
  await expect(shopper).toHaveURL(`${STORE}/pages/returns`);
});
