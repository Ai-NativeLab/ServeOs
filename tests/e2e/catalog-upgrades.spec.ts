import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { and, eq } from "drizzle-orm";
// Static imports only (see offline-payment.spec.ts): none of these touch the
// database until first used.
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { listBranches } from "@/server/branches/service";
import { products } from "@/server/catalog/schema";
import { orders } from "@/server/ordering/schema";
import { addProductImage } from "@/server/catalog/images";

loadEnv({ path: ".env.local" });

/**
 * G9 (#230) — "a merchant uploads a catalog from a spreadsheet and a buyer's
 * approved review shows on the product."
 *
 * Requires `npm run db:seed` (tenant "roma", owner@roma.com / owner1234) and a
 * server started with EMAIL_PROVIDER=fake. The one shortcut: the test moves the
 * order to `completed` directly in the database — the order state machine is
 * not what this spec is about, and the review rule only reads the status.
 */

const ROOT = "http://localhost:3000";
const STORE = "http://roma.serveos.localhost:3000";
const SLUG = "roma";
const RUN = Date.now();
const SKU = `E2E-${RUN}`;
const NAME = `E2E Import ${RUN}`;
const COMMENT = `Lovely, run ${RUN}`;

test.describe.configure({ mode: "serial" });

let tenantId = "";
let branchId = "";

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  const branches = await listBranches(tenant.id);
  if (branches.length === 0) throw new Error(`Tenant "${SLUG}" has no branch — run \`npm run db:seed\` first.`);
  branchId = branches[0].id;
});

async function ownerSignIn(page: Page) {
  await page.goto(`${ROOT}/login`);
  await page.getByPlaceholder("e.g. roma").fill("roma");
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test("a merchant imports a product from a spreadsheet, with a preview first", async ({ page }) => {
  await ownerSignIn(page);
  await page.goto(`${ROOT}/dashboard/menu/import`);
  await expect(page.getByRole("heading", { name: "Import and export" })).toBeVisible();

  const header = "sku,name_en,name_ar,description_en,description_ar,category_en,category_ar,price,published,brand,track_stock,stock,variant_sku,variant_name_en,variant_name_ar,variant_price,variant_stock";
  const bad = `,No SKU,بلا رمز,,,E2E Imports,واردات,1,true,,,,,,,,`;
  const good = `${SKU},${NAME},صنف تجريبي ${RUN},Imported by the e2e suite,,E2E Imports,واردات,9.50,true,,,,,,,,`;

  // A file with a bad row is previewed and refused as a whole.
  await page.getByLabel("CSV file").setInputFiles({ name: "catalog.csv", mimeType: "text/csv", buffer: Buffer.from(`﻿${header}\r\n${good}\r\n${bad}\r\n`) });
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByText("SKU is required")).toBeVisible();
  await expect(page.getByRole("button", { name: "Import all rows" })).toBeDisabled();

  // The fixed file imports.
  await page.getByLabel("CSV file").setInputFiles({ name: "catalog.csv", mimeType: "text/csv", buffer: Buffer.from(`﻿${header}\r\n${good}\r\n`) });
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByRole("cell", { name: "create" })).toBeVisible();
  await page.getByRole("button", { name: "Import all rows" }).click();
  await expect(page.getByText("Imported: 1 created, 0 updated")).toBeVisible();

  // It is on the storefront.
  await page.goto(`${STORE}/`);
  await expect(page.getByText(NAME).first()).toBeVisible();
});

test("the buyer of a completed order reviews it; once approved, the review shows on the product", async ({ page, request, browser }) => {
  const [product] = await withTenant(tenantId, (tx) => tx.select({ id: products.id }).from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.sku, SKU))));
  expect(product, "the imported product").toBeTruthy();

  const res = await request.post(`${ROOT}/api/orders`, {
    data: {
      slug: SLUG, branchId, fulfillmentType: "pickup", customerName: `Mona Reviewer${RUN}`, customerPhone: "01012345678",
      lines: [{ productId: product.id, quantity: 1, selectedOptionIds: [] }],
    },
  });
  expect(res.status()).toBe(201);
  const placed = await res.json() as { orderId: string; statusToken: string };
  await withTenant(tenantId, (tx) => tx.update(orders).set({ status: "completed" }).where(eq(orders.id, placed.orderId)));

  // The buyer, holding the order link, rates the line.
  const buyer = await browser.newPage();
  await buyer.goto(`${STORE}/order/${placed.statusToken}`);
  await expect(buyer.getByRole("heading", { name: "Rate what you ordered" })).toBeVisible();
  await buyer.getByRole("radio", { name: "5 of 5" }).check({ force: true });
  await buyer.getByLabel("Comment (optional)").fill(COMMENT);
  await buyer.getByRole("button", { name: "Send review" }).click();
  await expect(buyer.getByRole("status")).toContainText("once the store approves it");

  // Not shown before the merchant approves it.
  await ownerSignIn(page);
  await page.goto(`${ROOT}/dashboard/menu/reviews`);
  const card = page.locator("div").filter({ hasText: COMMENT }).filter({ has: page.getByRole("button", { name: "Approve" }) }).last();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Review published")).toBeVisible();

  // On the storefront: the rating and the review, first name only.
  await buyer.goto(`${STORE}/`);
  await buyer.getByRole("button", { name: new RegExp(`(View|Configure) ${NAME}`) }).first().click();
  const sheet = buyer.getByRole("dialog");
  await expect(sheet.getByText("5 ★ · 1 review").first()).toBeVisible();
  await expect(sheet.getByText(COMMENT)).toBeVisible();
  await expect(sheet.getByText("Mona", { exact: true })).toBeVisible();
  await expect(sheet.getByText(`Reviewer${RUN}`)).toHaveCount(0);
  await buyer.close();
});

test("the product sheet's gallery moves by keyboard and by its buttons", async ({ page }) => {
  const [product] = await withTenant(tenantId, (tx) => tx.select({ id: products.id }).from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.sku, SKU))));
  // Two gallery images (the images need not load for the controls to work).
  await addProductImage(tenantId, product.id, `${STORE}/icon.svg?a=${RUN}`);
  await addProductImage(tenantId, product.id, `${STORE}/icon.svg?b=${RUN}`);

  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: new RegExp(`(View|Configure) ${NAME}`) }).first().click();
  const sheet = page.getByRole("dialog");
  const gallery = sheet.locator('[aria-roledescription="carousel"]');
  await expect(gallery).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Show image 1" })).toHaveAttribute("aria-current", "true");

  await gallery.locator("[tabindex='0']").focus();
  await page.keyboard.press("ArrowRight");
  await expect(sheet.getByRole("button", { name: "Show image 2" })).toHaveAttribute("aria-current", "true");
  await sheet.getByRole("button", { name: "Previous image" }).click();
  await expect(sheet.getByRole("button", { name: "Show image 1" })).toHaveAttribute("aria-current", "true");
});
