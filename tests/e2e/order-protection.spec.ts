import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { missedOrders } from "@/server/missed-orders";
import { blockedPhones, setOrderProtection } from "@/server/risk";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { phoneKey } from "@/lib/phone";

// Requires: `npm run db:seed` (roma, owner@roma.com / owner1234, "Garlic Bread").
// G6 (#236) done-when: a merchant can block a number in one action, and the
// store's own rules refuse orders with an honest message, kept as missed orders.

loadEnv({ path: ".env.local" });
const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const RUN = Date.now().toString(36);
const NAME = `E2E Protect ${RUN}`;
const BLOCKED = `010${String(Date.now()).slice(-8)}`;
const LIMITED = `011${String(Date.now()).slice(-8)}`;
const HASTY = `012${String(Date.now()).slice(-8)}`;

test.describe.configure({ mode: "serial" });

test.afterAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) return;
  await withTenant(tenant.id, async (tx) => {
    await tx.delete(missedOrders).where(eq(missedOrders.customerName, NAME));
    await tx.delete(blockedPhones).where(eq(blockedPhones.phoneKey, phoneKey(BLOCKED)));
  });
  await setOrderProtection(tenant.id, { maxOrdersPerPhonePerDay: null, botCheck: false, minSecondsOnPage: 4 }, { fingerprint: emptyFingerprint(), actorType: "system" });
});

async function checkout(page: Page, phone: string) {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await page.getByRole("button", { name: "Pickup" }).click();
  await page.getByPlaceholder("Name").fill(NAME);
  await page.locator("#co-phone").fill(phone);
  await page.getByRole("button", { name: /Place order/ }).click();
}

const missedReasons = async (phone: string) => {
  const tenant = (await getTenantBySlug(SLUG))!;
  const rows = await withTenant(tenant.id, (tx) => tx.select().from(missedOrders).where(eq(missedOrders.customerName, NAME)));
  return rows.filter((r) => r.phoneKey === phoneKey(phone)).map((r) => r.reason);
};

test("a number blocked from the dashboard cannot order: neutral message, kept as a missed order", async ({ page }) => {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.goto("/dashboard/settings/protection");
  await page.locator("#block-phone").fill(BLOCKED);
  await page.getByRole("button", { name: "Block number" }).click();
  await expect(page.getByTestId("blocked-numbers")).toContainText(BLOCKED);

  await checkout(page, BLOCKED);
  await expect(page.getByText("We could not place this order. Please contact the store.")).toBeVisible();
  await expect(page).not.toHaveURL(/\/order\//);
  await expect.poll(() => missedReasons(BLOCKED), { timeout: 10_000 }).toContain("blocked_phone");
});

test("past the per-phone daily limit the shopper is told, and the attempt is kept", async ({ page }) => {
  const tenant = (await getTenantBySlug(SLUG))!;
  await setOrderProtection(tenant.id, { maxOrdersPerPhonePerDay: 1 }, { fingerprint: emptyFingerprint(), actorType: "system" });
  await checkout(page, LIMITED);
  await page.waitForURL(/\/order\//, { timeout: 20_000 });
  await checkout(page, LIMITED);
  await expect(page.getByText("You have reached this store's daily order limit for this number. Please contact the store.")).toBeVisible();
  await expect.poll(() => missedReasons(LIMITED), { timeout: 10_000 }).toContain("phone_limit");
});

test("with the bot check on, a shopper who submits too fast keeps their order and places it a moment later (review fix)", async ({ page, context }) => {
  const tenant = (await getTenantBySlug(SLUG))!;
  await setOrderProtection(tenant.id, { maxOrdersPerPhonePerDay: null, botCheck: true, minSecondsOnPage: 12 }, { fingerprint: emptyFingerprint(), actorType: "system" });
  await checkout(page, HASTY);
  // The checkout page set the browser's checkout cookie (HttpOnly) the token is bound to.
  expect((await context.cookies()).find((c) => c.name === "serveos_checkout")?.httpOnly).toBe(true);
  // The hidden field: a name autofill does not fill, out of reach of assistive technology.
  const trap = page.locator('input[name="sv_hp_ref"]');
  await expect(trap).toHaveAttribute("autocomplete", "off");
  await expect(trap).toHaveAttribute("tabindex", "-1");
  await expect(page.locator('[aria-hidden="true"]:has(input[name="sv_hp_ref"])')).toHaveCount(1);
  await expect(page.getByText("Please wait a moment, then place your order again.")).toBeVisible();
  await expect(page.getByPlaceholder("Name")).toHaveValue(NAME);
  await expect.poll(() => missedReasons(HASTY), { timeout: 10_000 }).toContain("bot_suspected");
  await page.waitForTimeout(12_000);
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\//, { timeout: 20_000 });
});

