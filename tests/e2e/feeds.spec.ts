import { test, expect, type Page } from "@playwright/test";

// Requires: `npm run db:seed` (owner@roma.com / owner1234, slug roma).
// S8 (#240): an owner switches on the Meta feed, copies its URL, the store
// host serves it, and rotating the URL retires the old one.

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill("roma");
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test("owner enables the Meta feed, the store serves it, and rotating retires the old URL", async ({ page, request }) => {
  await signIn(page);
  await page.goto("/dashboard/settings/feeds");
  await expect(page.getByRole("heading", { name: "Product feeds" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Product feeds" })).toBeVisible();

  const meta = page.getByTestId("feed-meta");
  const box = meta.getByRole("checkbox");
  if (!(await box.isChecked())) await box.check();
  await page.getByRole("button", { name: "Save" }).click();
  const urlBox = page.getByTestId("feed-url-meta");
  await expect(urlBox).toBeVisible();
  const url = (await urlBox.textContent())!.trim();
  expect(url).toMatch(/^http:\/\/roma\.serveos\.localhost:3000\/feeds\/[A-Za-z0-9_-]{43}\/meta\.xml$/);

  const res = await request.get(url);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("application/xml");
  expect(await res.text()).toContain('<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">');

  await page.reload();
  await expect(page.getByTestId("feed-run-meta")).toContainText("Last generated");

  await page.getByRole("checkbox", { name: "I understand the old feed URLs stop working" }).check();
  await page.getByRole("button", { name: "Rotate URLs" }).click();
  await expect(urlBox).not.toHaveText(url);
  const rotated = (await urlBox.textContent())!.trim();
  expect((await request.get(url)).status()).toBe(404);
  expect((await request.get(rotated)).status()).toBe(200);
});
