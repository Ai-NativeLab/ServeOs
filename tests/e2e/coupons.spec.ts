import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrderByToken } from "@/server/ordering/service";
import { createPromotion, getOrderPromotions } from "@/server/promotions";
import { emptyFingerprint } from "@/server/audit/fingerprint";

// Requires: `npm run db:seed` (roma, with the simple "Garlic Bread" starter).
// #225: a shopper applies a coupon at checkout, sees the discount, and the
// order the server records carries exactly that discount and that code.

loadEnv({ path: ".env.local" });

const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const RUN = Date.now().toString(36).toUpperCase();
const CODE = `E2E${RUN}`;
const OLD = `OLD${RUN}`;

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  const audit = { fingerprint: emptyFingerprint() };
  await createPromotion(tenant.id, { nameEn: "E2E ten off", code: CODE, type: "fixed", value: "10", channels: ["web"] }, audit);
  await createPromotion(tenant.id, { nameEn: "E2E expired", code: OLD, type: "fixed", value: "10", endsAt: new Date("2020-01-02T00:00:00Z"), startsAt: new Date("2020-01-01T00:00:00Z") }, audit);
});

async function toCheckout(page: import("@playwright/test").Page) {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  await page.getByRole("button", { name: "Pickup" }).click();
}

test("an expired code is refused with a clear message", async ({ page }) => {
  await toCheckout(page);
  await page.locator("#co-coupon").fill(OLD.toLowerCase());
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "That code has expired." })).toBeVisible();
});

test("a shopper applies a coupon and the placed order carries it", async ({ page }) => {
  await toCheckout(page);
  const totalBefore = await page.getByRole("button", { name: /Place order/ }).textContent();

  await page.locator("#co-coupon").fill(CODE.toLowerCase());
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText(`Code ${CODE} applied`)).toBeVisible();
  await expect(page.getByTestId("line-discount")).toBeVisible();
  await expect(page.getByRole("button", { name: /Place order/ })).not.toHaveText(totalBefore ?? "");

  await page.getByPlaceholder("Name").fill(`E2E Coupon ${RUN}`);
  await page.getByLabel(/Phone/).fill("01000000000");
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });

  const token = new URL(page.url()).pathname.split("/").pop()!;
  const tenant = (await getTenantBySlug(SLUG))!;
  const order = await getOrderByToken(tenant.id, token);
  expect(order).not.toBeNull();
  const [applied] = await getOrderPromotions(tenant.id, order!.id);
  expect(applied).toMatchObject({ code: CODE, lineDiscount: "10.00" });
  expect(order!.items[0].discountAmount).toBe("10.00");
});
