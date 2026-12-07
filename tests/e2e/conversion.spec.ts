import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrderByToken } from "@/server/ordering/service";
import { createPromotion, deletePromotion, getOrderPromotions, listPromotions } from "@/server/promotions";
import { createProduct, listProducts, updateProduct } from "@/server/catalog/service";
import { setBundleComponents } from "@/server/catalog/bundles";
import { emptyFingerprint } from "@/server/audit/fingerprint";

// Requires: `npm run db:seed` (roma: "Garlic Bread" 55 and "Bruschetta" 75, simple starters).
// #237: a quantity offer chosen on the product sheet, and a bundle sold as one
// line, both land on the order exactly as the shopper saw them.

loadEnv({ path: ".env.local" });

const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const RUN = Date.now().toString(36).toUpperCase();
const COMBO = `E2E Combo ${RUN}`;

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  const audit = { fingerprint: emptyFingerprint() };
  const products = await listProducts(tenant.id);
  const garlic = products.find((p) => p.nameEn === "Garlic Bread")!;
  const bruschetta = products.find((p) => p.nameEn === "Bruschetta")!;
  // One quantity offer per product: clear an earlier run's.
  for (const p of await listPromotions(tenant.id)) {
    if (p.type === "quantity_tiers" && p.productIds.includes(garlic.id)) await deletePromotion(tenant.id, p.id, audit);
  }
  await createPromotion(tenant.id, {
    nameEn: "E2E buy more", type: "quantity_tiers", productIds: [garlic.id], channels: ["web"],
    tiers: [{ minQuantity: 2, kind: "percent", value: "10" }, { minQuantity: 3, kind: "percent", value: "15" }],
  }, audit);
  const combo = await createProduct(tenant.id, { nameEn: COMBO, nameAr: COMBO, basePrice: "100", categoryId: garlic.categoryId });
  await updateProduct(tenant.id, combo.id, { isPublished: true });
  await setBundleComponents(tenant.id, combo.id, [{ productId: garlic.id, quantity: 1 }, { productId: bruschetta.id, quantity: 1 }], audit);
});

async function placeFromCart(page: import("@playwright/test").Page, name: string) {
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  await page.getByRole("button", { name: "Pickup" }).click();
  await page.getByPlaceholder("Name").fill(name);
  await page.getByLabel(/Phone/).fill("01000000000");
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });
  const token = new URL(page.url()).pathname.split("/").pop()!;
  const tenant = (await getTenantBySlug(SLUG))!;
  return { tenant, order: (await getOrderByToken(tenant.id, token))! };
}

test("a shopper picks a quantity tier on the product sheet and the order carries it", async ({ page }) => {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "View Garlic Bread" }).first().click();
  await expect(page.getByTestId("quantity-tiers")).toBeVisible();
  await page.getByRole("button", { name: /2\+ · 10% off/ }).click();
  await page.getByRole("button", { name: /^Add — / }).click();
  const { tenant, order } = await placeFromCart(page, `E2E Tiers ${RUN}`);
  expect(order.items[0].quantity).toBe(2);
  const applied = await getOrderPromotions(tenant.id, order.id);
  // 2 × 55 = 110, 10% off = 11.00.
  expect(applied.find((a) => a.type === "quantity_tiers")).toMatchObject({ lineDiscount: "11.00" });
});

test("a bundle is one cart line and the order records its components at the bundle price", async ({ page }) => {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: `View ${COMBO}` }).first().click();
  await expect(page.getByTestId("bundle-contents")).toContainText("Garlic Bread");
  await page.getByRole("button", { name: /^Add — / }).click();
  const { order } = await placeFromCart(page, `E2E Bundle ${RUN}`);
  expect(order.items.map((i) => i.nameEn).sort()).toEqual(["Bruschetta", "Garlic Bread"]);
  const charged = order.items.reduce((s, i) => s + Math.round(Number(i.lineTotal) * 100), 0) / 100;
  expect(charged).toBe(100);
});
