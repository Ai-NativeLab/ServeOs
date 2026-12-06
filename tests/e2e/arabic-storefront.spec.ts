import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts for why (Playwright only
// resolves the "@/*" alias for statically imported modules).
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { listBranches, createBranch, updateBranchOrdering, createDeliveryArea, listDeliveryAreas } from "@/server/branches/service";
import { listCategories, createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { getOrderByToken } from "@/server/ordering/service";

// Same reason as offline-payment.spec.ts: Playwright is its own Node process,
// so DATABASE_URL has to be loaded here (CI sets it in the job environment).
loadEnv({ path: ".env.local" });

/**
 * R1 — the Arabic storefront, end to end.
 *
 * The seeded demo stores carry English content (name, tagline, descriptions),
 * so "no English on the page" cannot be asserted against them. This spec owns
 * a small Arabic-default store instead, created through the same services the
 * dashboard uses and left in place between runs (idempotent).
 */
const SLUG = "nile-ar";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const STORE_NAME = "مطعم النيل";

let tenantId = "";

test.beforeAll(async () => {
  let tenant = await getTenantBySlug(SLUG);
  if (!tenant) {
    await seedDefaultPlans();
    [tenant] = await db.insert(tenants).values({
      slug: SLUG, name: STORE_NAME, country: "EG", status: "active", vertical: "restaurant",
      defaultLocale: "ar", tagline: "أكل مصري على أصوله", cuisine: "مصري",
    }).returning();
    await startTrial(tenant.id, "pro");
  }
  tenantId = tenant.id;
  // The point of the spec: the store's saved default, not a cookie, picks Arabic.
  await db.update(tenants).set({ defaultLocale: "ar", status: "active" }).where(eq(tenants.id, tenantId));

  let [branch] = await listBranches(tenantId);
  if (!branch) branch = await createBranch(tenantId, { name: "الفرع الرئيسي" });
  // open === close means open 24h, so the run does not depend on the clock.
  await updateBranchOrdering(tenantId, branch.id, {
    acceptingOrders: true,
    openingHours: Array.from({ length: 7 }, (_, day) => ({ day, open: "00:00", close: "00:00", closed: false })),
  });
  if ((await listDeliveryAreas(tenantId, branch.id)).length === 0) {
    await createDeliveryArea(tenantId, branch.id, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0", etaMinutes: 35 });
  }
  if ((await listCategories(tenantId)).length === 0) {
    const cat = await createCategory(tenantId, { nameEn: "Mains", nameAr: "الأطباق الرئيسية" });
    for (const p of [
      { nameEn: "Koshari", nameAr: "كشري", descriptionEn: "Rice, lentils, pasta.", descriptionAr: "أرز وعدس ومكرونة بالصلصة.", basePrice: "60" },
      { nameEn: "Molokhia", nameAr: "ملوخية", descriptionEn: "Jute leaf stew.", descriptionAr: "ملوخية خضراء بالثوم.", basePrice: "85" },
    ]) {
      const created = await createProduct(tenantId, { ...p, categoryId: cat.id });
      await updateProduct(tenantId, created.id, { isPublished: true });
    }
  }
});

// No language cookie at all: these tests are about what a first-time shopper gets.
test.use({ storageState: { cookies: [], origins: [] } });

/**
 * Everything the shopper can read on the page, minus the two things that are
 * legitimately Latin: the switch (it names the OTHER language) and the phone
 * format hint (a digit pattern). Anything left is English interface text.
 */
async function expectNoEnglish(page: Page) {
  const text = await page.evaluate(() => document.body.innerText);
  const leftovers = text
    .replace(/English/g, " ")
    .replace(/\b0[15]X+\b/g, " ")
    .match(/[A-Za-z]{2,}/g);
  expect(leftovers ?? [], `English text on ${page.url()}`).toEqual([]);
}

test("a shopper on an Arabic-default store orders without seeing English, and the order records ar", async ({ page, context }) => {
  await page.goto(`${STORE}/`);

  // The proxy resolved the store's default once and remembered it for this
  // shopper, so later requests carry the answer instead of asking again.
  const remembered = (await context.cookies()).find((c) => c.name === "serveos-locale");
  expect(remembered?.value).toBe("ar");
  expect(remembered?.path).toBe("/");
  expect(remembered!.expires - Date.now() / 1000).toBeGreaterThan(300 * 24 * 60 * 60);

  // The store's default locale reached the document itself.
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  // R5: the tab carries the store's name, not the platform's.
  await expect(page).toHaveTitle(STORE_NAME);
  await expect(page.getByRole("heading", { name: STORE_NAME })).toBeVisible();
  await expect(page.getByRole("heading", { name: "كشري" })).toBeVisible();
  await expectNoEnglish(page);

  // Cart.
  await page.getByRole("button", { name: "أضف كشري إلى السلة" }).click();
  await page.getByRole("button", { name: /عرض السلة/ }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByText("كشري")).toBeVisible();
  await expect(drawer.getByText("المجموع الفرعي")).toBeVisible();
  await expectNoEnglish(page);
  await drawer.getByRole("link", { name: /إتمام الطلب/ }).click();

  // Checkout, as a delivery to an area named in Arabic.
  await expect(page.getByRole("heading", { name: "إتمام الطلب" })).toBeVisible();
  const area = page.getByLabel("المنطقة");
  await expect(area.locator("option")).toHaveCount(2);
  await expect(area.locator("option").nth(1)).toContainText("المعادي");
  await area.selectOption({ index: 1 });
  await page.getByLabel("الاسم").fill("أحمد سمير");
  await page.getByLabel(/الهاتف/).fill("01012345678");
  await page.getByLabel("العنوان").fill("شارع 9، عمارة 12");
  await expect(page.getByText("كشري")).toBeVisible();
  await expectNoEnglish(page);
  await page.getByRole("button", { name: /تأكيد الطلب/ }).click();

  // Confirmation.
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });
  await expect(page.getByRole("heading", { name: /طلب #\d+/ })).toBeVisible({ timeout: 15000 });
  await expect(page.getByText("قيد الانتظار")).toBeVisible();
  await expect(page.getByText("كشري")).toBeVisible();
  await expect(page.getByText("المعادي")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expectNoEnglish(page);

  // The order itself records the language it was placed in.
  const token = new URL(page.url()).pathname.split("/").pop()!;
  const order = await getOrderByToken(tenantId, token);
  expect(order?.locale).toBe("ar");
});

test("a page that does not exist is an Arabic page with a way back to the store", async ({ page }) => {
  const res = await page.goto(`${STORE}/no-such-page`);
  expect(res?.status()).toBe(404);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.getByRole("heading", { name: "الصفحة غير موجودة" })).toBeVisible();
  await expectNoEnglish(page);
  await page.getByRole("link", { name: "العودة إلى المتجر" }).click();
  await expect(page.getByRole("heading", { name: STORE_NAME })).toBeVisible();
});

test("the header switch moves the storefront to English and back, and the choice sticks", async ({ page }) => {
  await page.goto(`${STORE}/`);
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");

  await page.getByRole("button", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  await expect(page.getByRole("button", { name: "Add Koshari to cart" })).toBeVisible();

  // The cookie outlives the page: a fresh navigation is still English…
  await page.goto(`${STORE}/account`);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { name: "Your account" })).toBeVisible();

  // …until the shopper switches back.
  await page.getByRole("button", { name: "العربية" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.getByRole("heading", { name: "حسابك" })).toBeVisible();
});
