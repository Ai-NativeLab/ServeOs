import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrder } from "@/server/ordering/service";
import { missedOrders } from "@/server/missed-orders";

// Requires: `npm run db:seed` (roma, owner@roma.com / owner1234, "Garlic Bread").
// G5 (#228) done-when: a checkout abandoned after the phone is entered appears
// in the dashboard and can be turned into an order.

loadEnv({ path: ".env.local" });
const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const RUN = Date.now().toString(36);
const NAME = `E2E Missed ${RUN}`;
const PHONE = `010${String(Date.now()).slice(-8)}`;

test.afterAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (tenant) await withTenant(tenant.id, (tx) => tx.delete(missedOrders).where(eq(missedOrders.customerName, NAME)));
});

test("an abandoned checkout appears in the dashboard and is converted into an order", async ({ page }) => {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByTestId("missed-notice")).toHaveText("Details you enter here may be kept for up to 30 days even if you don't place the order, and the store may contact you about it.");
  await page.getByRole("button", { name: "Pickup" }).click();
  await page.getByPlaceholder("Name").fill(NAME);
  await page.locator("#co-phone").fill(PHONE);
  // The shopper leaves: the page sends its snapshot as it goes.
  await page.goto(`${STORE}/`);

  const tenant = (await getTenantBySlug(SLUG))!;
  await expect.poll(async () => (await withTenant(tenant.id, (tx) =>
    tx.select().from(missedOrders).where(eq(missedOrders.customerName, NAME)))).length, { timeout: 10_000 }).toBe(1);

  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.goto(`/dashboard/missed-orders?q=${encodeURIComponent(NAME)}`);
  const row = page.getByTestId("missed-order-row").filter({ hasText: NAME });
  await expect(row).toContainText("Left checkout");
  await expect(row).toContainText("Garlic Bread");
  await row.getByRole("link", { name: NAME }).click();
  await page.getByRole("button", { name: "Convert to order" }).click();
  await page.waitForURL(/\/dashboard\/orders\/[0-9a-f-]+$/, { timeout: 20_000 });

  const orderId = new URL(page.url()).pathname.split("/").pop()!;
  const order = await getOrder(tenant.id, orderId);
  expect(order.customerName).toBe(NAME);
  expect(order.items[0].nameEn).toBe("Garlic Bread");
  // Once converted, only the order link and the status stay (review fix).
  const [missed] = await withTenant(tenant.id, (tx) => tx.select().from(missedOrders).where(eq(missedOrders.convertedOrderId, orderId)));
  expect(missed).toMatchObject({ status: "converted", reason: "abandoned", customerName: null, phone: null });
});
