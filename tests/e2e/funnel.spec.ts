import { test, expect } from "@playwright/test";

// Requires: `npm run db:seed` (owner@roma.com / owner1234, slug roma).
// G14 (#241): shoppers' visits to the storefront reach the first-party
// beacon, and the owner sees it on Analytics → Funnel with the drop-off steps,
// the campaign table and the per-day table.

test("storefront visits show up on the owner's funnel report", async ({ page, browser }) => {
  // Five shoppers (five sessions) from one campaign: a campaign with no orders
  // and fewer than five visits is folded into "other" on the report.
  for (let i = 0; i < 5; i++) {
    const shopper = await browser.newContext();
    const shop = await shopper.newPage();
    const beacon = shop.waitForRequest((r) => r.url().endsWith("/api/funnel") && r.method() === "POST");
    await shop.goto("http://roma.serveos.localhost:3000/?utm_source=e2e&utm_campaign=funnel-check");
    // The server-rendered page carries the token the beacon must present.
    await expect(shop.locator("body")).toHaveAttribute("data-funnel-token", /\S+/);
    const req = await beacon;
    // navigator.sendBeacon's body is not exposed to Playwright; the campaign
    // row on the report below proves what was recorded.
    expect((await req.response())?.status()).toBe(204);
    await shopper.close();
  }

  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill("roma");
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.goto("/dashboard/analytics/funnel");
  await expect(page.getByRole("heading", { name: "Funnel" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Funnel" })).toBeVisible();
  await expect(page.getByTestId("funnel-steps")).toContainText("Visited");
  await expect(page.getByTestId("funnel-kpis")).toContainText("Conversion rate");
  const sources = page.getByTestId("funnel-sources");
  await expect(sources.getByRole("row").filter({ hasText: "funnel-check" })).toContainText("e2e");
  await expect(page.getByTestId("funnel-daily")).toBeVisible();
});
