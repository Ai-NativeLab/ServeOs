import { test, expect, type Browser, type Page } from "@playwright/test";

// Requires: `npm run db:seed` (owner@roma.com / owner1234 and
// staff@roma.com / staff1234, slug roma).

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill("roma");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

/** Staff cannot create items or receive stock, so the owner sets the shelf up first. */
async function ownerStocksAnItem(browser: Browser, name: string, qty: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, "owner@roma.com", "owner1234");

  await page.goto("/dashboard/inventory/items/new");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Base unit").selectOption("g");
  await page.getByRole("button", { name: "Create item" }).click();
  await expect(page).toHaveURL(/\/dashboard\/inventory$/);

  const row = page.getByRole("row", { name: new RegExp(name) });
  await row.getByRole("button", { name: "Receive" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Quantity").fill(qty);
  await dialog.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByText("Stock received")).toBeVisible();
  // The item's stock landed in the kitchen: an ingredient's consumption location.
  await expect(row.getByRole("cell", { name: "Kitchen" })).toBeVisible();
  await context.close();
}

test("staff counts a shelf from the dashboard and the ledger takes the adjustment", async ({ page, browser }) => {
  const item = `Count Flour ${Date.now()}`;
  await ownerStocksAnItem(browser, item, "10");

  await signIn(page, "staff@roma.com", "staff1234");
  await page.goto("/dashboard/inventory");
  await page.getByRole("link", { name: "Stock counts" }).click();
  await expect(page.getByRole("heading", { name: "Stock counts", exact: true })).toBeVisible();

  await page.getByLabel("Storage location").selectOption({ label: "Kitchen · kitchen" });
  await page.getByRole("button", { name: "Start count" }).click();
  await expect(page).toHaveURL(/\/dashboard\/inventory\/counts\/[0-9a-f-]{36}$/);
  const countUrl = page.url();
  // Starting a count navigates to its sheet. A form whose action ends in a
  // redirect used to announce "Something went wrong" on the way there.
  await expect(page.getByRole("button", { name: "Save progress" })).toBeVisible();
  // Read once, a moment after landing, and NOT through a retrying assertion:
  // toHaveCount(0) would simply wait for the toast to time out and then pass.
  await page.waitForTimeout(1500);
  expect(await page.locator("[data-sonner-toast]").allInnerTexts()).toEqual([]);

  const row = page.getByRole("row", { name: new RegExp(item) });
  const counted = page.getByLabel(`Counted quantity for ${item}`);
  // System figure 10; nothing counted yet, so no variance to show.
  await expect(row.getByRole("cell").nth(2)).toHaveText("10");
  await expect(row.getByRole("cell").nth(4)).toHaveText("—");

  // An unreadable figure is refused by name, and nothing is saved.
  await counted.fill("7,5");
  await expect(row.getByRole("cell").nth(4)).toHaveText("Not a number");
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText(`${item}: enter a number of zero or more, or leave it empty`)).toBeVisible();

  // A decimal typed as text shows its variance as it is typed.
  await counted.fill("7.5");
  await expect(row.getByRole("cell").nth(4)).toHaveText("−2.5");
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText("Progress saved")).toBeVisible();

  // Progress survives leaving the page, and the list shows the count in progress.
  await page.goto("/dashboard/inventory/counts");
  const listed = page.getByRole("row", { name: /Kitchen/ }).filter({ hasText: "In progress" });
  await expect(listed).toBeVisible();
  await listed.getByRole("link", { name: "Continue" }).click();
  await expect(page).toHaveURL(countUrl);
  await expect(page.getByLabel(`Counted quantity for ${item}`)).toHaveValue("7.5");

  await page.getByRole("button", { name: "Complete count" }).click();
  await page.getByRole("button", { name: "Complete and post adjustments" }).click();
  await expect(page.getByText("Count completed — adjustments posted")).toBeVisible();

  // The count is now a fixed record…
  await expect(page.getByText(/^Completed /)).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  const recorded = page.getByRole("row", { name: new RegExp(item) });
  await expect(recorded.getByRole("cell").nth(3)).toHaveText("7.5");
  await expect(recorded.getByRole("cell").nth(4)).toHaveText("−2.5");

  // …it is listed among past counts…
  await page.goto("/dashboard/inventory/counts");
  await expect(page.getByRole("row", { name: /Kitchen/ }).filter({ hasText: "Completed" }).first()).toBeVisible();

  // …and stock on hand now reads what was actually on the shelf.
  await page.goto("/dashboard/inventory");
  await expect(page.getByRole("row", { name: new RegExp(item) }).getByRole("cell").nth(4)).toHaveText("7.5");
});
