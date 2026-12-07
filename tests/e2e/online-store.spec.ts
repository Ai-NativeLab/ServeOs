import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts (Playwright resolves "@/*"
// only for statically imported modules).
import { getTenantBySlug } from "@/server/tenancy";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";

loadEnv({ path: ".env.local" });

/**
 * S1 done-when: a new seller registers as an online store, publishes a product
 * and receives an order shipped to an address — without touching branch or
 * opening-hours settings.
 *
 * Requires: plans seeded (`npm run db:seed`), and `<slug>.serveos.localhost`
 * resolving to 127.0.0.1. Registration and the shipping zone go through the
 * dashboard; the product is created through the same catalog services the
 * menu screens call (the menu UI has its own specs).
 */
const run = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

test("an online store registers, adds a shipping zone, and receives a shipped order", async ({ page, browser }) => {
  const id = run();
  const slug = `ship-${id}`;

  // ── Register as an online store ────────────────────────────────────────
  await page.goto("/register");
  await page.getByRole("button", { name: "Online store" }).click();
  await page.getByLabel("Store name").fill("Nile Threads");
  await page.getByLabel("Subdomain").fill(slug);
  await page.getByLabel("Your name").fill("Mona");
  await page.getByLabel("Email").fill(`owner-${id}@example.com`);
  await page.getByLabel("Password").fill("correcthorse1");
  await page.getByRole("button", { name: "Start free trial" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // The checklist asks for products and shipping — never branches or hours.
  await expect(page.getByText("Add a shipping zone")).toBeVisible();
  await expect(page.getByText("Set opening hours")).toHaveCount(0);
  await expect(page.getByText("Add a branch")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Branches" })).toHaveCount(0);

  // ── Add a shipping zone ─────────────────────────────────────────────────
  await page.goto("/dashboard/settings/shipping");
  await page.getByLabel("Zone name (English)").fill("Cairo & Giza");
  await page.getByLabel("Zone name (Arabic)").fill("القاهرة والجيزة");
  await page.getByLabel("Governorates or areas").fill("Cairo\nGiza");
  await page.getByLabel("Shipping fee").fill("50");
  await page.getByLabel("Minimum days").fill("2");
  await page.getByLabel("Maximum days").fill("4");
  await page.getByRole("button", { name: "Add zone" }).click();
  await expect(page.getByTestId("shipping-zone")).toContainText("Cairo, Giza");

  // ── Publish a product ───────────────────────────────────────────────────
  const tenant = await getTenantBySlug(slug);
  expect(tenant?.vertical).toBe("online_store");
  const cat = await createCategory(tenant!.id, { nameEn: "Shirts", nameAr: "قمصان" });
  const shirt = await createProduct(tenant!.id, { nameEn: "Linen shirt", nameAr: "قميص كتان", basePrice: "400", categoryId: cat.id });
  await updateProduct(tenant!.id, shirt.id, { isPublished: true });

  // ── A shopper orders it, shipped to an address ─────────────────────────
  const shopper = await browser.newPage();
  const store = `http://${slug}.serveos.localhost:3000`;
  await shopper.goto(`${store}/`);
  await expect(shopper.getByText("Delivery in 2–4 days")).toBeVisible();
  await shopper.getByRole("button", { name: "Add Linen shirt to cart" }).click();
  await shopper.getByRole("button", { name: /View cart/ }).click();
  await shopper.getByRole("link", { name: /Checkout/ }).click();

  await expect(shopper.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  // Shipping is the only option: no pickup, no time slots.
  await expect(shopper.getByRole("button", { name: /pickup/i })).toHaveCount(0);
  await shopper.getByLabel("Name").fill("Ahmed");
  await shopper.getByLabel("Phone").fill("01012345678");
  await shopper.getByLabel("Governorate").selectOption({ label: "Giza" });
  await shopper.getByLabel("City / district").fill("Dokki");
  await shopper.getByLabel("Street and building number").fill("12 Tahrir St");
  await expect(shopper.getByTestId("shipping-quote")).toContainText("arrives in 2–4 days");
  await shopper.getByRole("button", { name: /Place order/ }).click();

  await expect(shopper).toHaveURL(/\/order\//);
  await expect(shopper.getByText("12 Tahrir St, Dokki, Giza")).toBeVisible();
  await expect(shopper.getByText(/Arrives in 2–4 days/)).toBeVisible();

  // ── The seller sees it ─────────────────────────────────────────────────
  await page.goto("/dashboard/orders");
  // The desktop table (the phone card list beside it is hidden at this width).
  const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Ahmed" }) });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Shipping");
});

test("the marketing site presents the online store trade in both languages", async ({ page }) => {
  await page.goto("/en");
  await page.getByRole("tab", { name: "Online store", exact: true }).click();
  await expect(page.getByText("Selling online, no shop?")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Shipping Zones", exact: true })).toBeVisible();
  await page.goto("/ar?trade=online_store");
  await expect(page.getByRole("tab", { name: "متجر إلكتروني", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("تبيع أونلاين بلا محل؟")).toBeVisible();
});
