import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts (Playwright resolves "@/*"
// only for statically imported modules).
import { getTenantBySlug } from "@/server/tenancy";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { getCourierAccount } from "@/server/shipping/couriers";
import { webhookToken } from "@/server/shipping/couriers/crypto";

loadEnv({ path: ".env.local" });

/**
 * S6 done-when, against the FAKE courier (it contacts nobody): an online
 * store connects a courier, sends a confirmed order to it, and the order
 * reaches "Delivered" through courier webhooks alone; the shopper sees the
 * courier and tracking number.
 *
 * Requires: plans seeded (`npm run db:seed`), `<slug>.serveos.localhost`
 * resolving to 127.0.0.1, the fake courier enabled (any non-production
 * server), and the SAME `COURIER_CREDENTIALS_KEY` in this process and in the
 * server (the webhook token is derived from it).
 */
const run = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

test("an order goes to the fake courier and is delivered through courier updates", async ({ page, browser, request, baseURL }) => {
  test.skip(!process.env.COURIER_CREDENTIALS_KEY, "COURIER_CREDENTIALS_KEY is not set for this run");
  const id = run();
  const slug = `cour-${id}`;
  const port = new URL(baseURL!).port;

  // ── Register an online store, add a zone and a product ──────────────────
  await page.goto("/register");
  await page.getByRole("button", { name: "Online store" }).click();
  await page.getByLabel("Store name").fill("Nile Threads");
  await page.getByLabel("Subdomain").fill(slug);
  await page.getByLabel("Your name").fill("Mona");
  await page.getByLabel("Email").fill(`owner-${id}@example.com`);
  await page.getByLabel("Password").fill("correcthorse1");
  await page.getByRole("button", { name: "Start free trial" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  await page.goto("/dashboard/settings/shipping");
  await page.getByLabel("Zone name (English)").fill("Cairo & Giza");
  await page.getByLabel("Zone name (Arabic)").fill("القاهرة والجيزة");
  await page.getByLabel("Governorates or areas").fill("Cairo\nGiza");
  await page.getByLabel("Shipping fee").fill("50");
  await page.getByLabel("Minimum days").fill("2");
  await page.getByLabel("Maximum days").fill("4");
  await page.getByRole("button", { name: "Add zone" }).click();
  await expect(page.getByTestId("shipping-zone")).toContainText("Cairo, Giza");

  const tenant = await getTenantBySlug(slug);
  const cat = await createCategory(tenant!.id, { nameEn: "Shirts", nameAr: "قمصان" });
  const shirt = await createProduct(tenant!.id, { nameEn: "Linen shirt", nameAr: "قميص كتان", basePrice: "400", categoryId: cat.id });
  await updateProduct(tenant!.id, shirt.id, { isPublished: true });

  // ── Connect the fake courier (owner settings) ───────────────────────────
  await page.goto("/dashboard/settings/couriers");
  await page.locator("#fake-apiKey").fill("e2e-fake-key-0001");
  await page.getByRole("button", { name: "Test and connect" }).last().click();
  await expect(page.getByTestId("courier-fake")).toContainText("Connected");
  await expect(page.getByTestId("courier-fake")).toContainText("••••0001");

  // ── A shopper orders, shipped to an address ─────────────────────────────
  const shopper = await browser.newPage();
  await shopper.goto(`http://${slug}.serveos.localhost:${port}/`);
  await shopper.getByRole("button", { name: "Add Linen shirt to cart" }).click();
  await shopper.getByRole("button", { name: /View cart/ }).click();
  await shopper.getByRole("link", { name: /Checkout/ }).click();
  await shopper.getByLabel("Name").fill("Ahmed");
  await shopper.getByLabel("Phone").fill("01012345678");
  await shopper.getByLabel("Governorate").selectOption({ label: "Giza" });
  await shopper.getByLabel("City / district").fill("Dokki");
  await shopper.getByLabel("Street and building number").fill("12 Tahrir St");
  await shopper.getByRole("button", { name: /Place order/ }).click();
  await expect(shopper).toHaveURL(/\/order\//);
  const shopperOrderUrl = shopper.url();

  // ── The seller confirms and sends it to the courier ─────────────────────
  await page.goto("/dashboard/orders");
  await expect(page.getByTestId("bulk-send")).toHaveCount(0); // pending orders are not sendable yet
  await page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Ahmed" }) }).getByRole("link").first().click();
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByRole("button", { name: "Send to courier" })).toBeVisible();
  await page.getByRole("button", { name: "Send to courier" }).click();
  const tracking = page.getByTestId("tracking-number");
  await expect(tracking).toBeVisible();
  const trackingNumber = (await tracking.textContent())!.trim();
  expect(trackingNumber).toMatch(/^FAKE/);

  // ── The courier reports progress through its webhook ────────────────────
  const account = await getCourierAccount(tenant!.id, "fake");
  const hook = `/api/couriers/fake/webhook/${account.endpointKey}`;
  const headers = { "X-ServeOS-Courier-Token": webhookToken(account.endpointKey), "Content-Type": "application/json" };
  expect((await request.post(hook, { data: { trackingNumber, status: "delivered" }, headers: { "Content-Type": "application/json" } })).status()).toBe(401);
  for (const [status, at] of [["picked_up", "2026-12-01T10:00:00Z"], ["out_for_delivery", "2026-12-02T08:00:00Z"], ["delivered", "2026-12-02T13:00:00Z"]]) {
    const res = await request.post(hook, { data: { trackingNumber, status, occurredAt: at }, headers });
    expect(res.status(), status).toBe(200);
  }

  await page.reload();
  await expect(page.getByText("Delivered").first()).toBeVisible();
  await expect(page.getByTestId("courier-card")).toContainText("collected by the courier");

  // ── The shopper sees the courier and the tracking number ────────────────
  await shopper.goto(shopperOrderUrl);
  await expect(shopper.getByTestId("order-tracking")).toContainText(trackingNumber);
  await expect(shopper.getByTestId("order-tracking")).toContainText("Test courier");
  await expect(shopper.getByRole("link", { name: "Track your parcel" })).toHaveAttribute("href", new RegExp(trackingNumber));
});
