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

/**
 * Starts (or resumes) the count on Roma's kitchen and brings `item` into view.
 *
 * The specs share one seeded database. A count left open by an earlier run is
 * resumed rather than restarted, and an item created since it started is not on
 * its sheet until it is added; and the sheet is paged, so the item is searched
 * for by name rather than assumed to be on the first page.
 */
async function openKitchenCountOn(page: Page, item: string) {
  // The option names its branch: every branch has a "Kitchen".
  await page.getByLabel("Storage location").selectOption({ label: "Main Branch — Kitchen · kitchen" });
  await page.getByRole("button", { name: "Start count" }).click();
  await expect(page).toHaveURL(/\/dashboard\/inventory\/counts\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("button", { name: "Save progress" })).toBeVisible();
  const addNew = page.getByRole("button", { name: /^Add (it|them) to the count$/ });
  if (await addNew.isVisible()) {
    await addNew.click();
    await expect(page.getByText("Items added to the count")).toBeVisible();
  }
  await page.getByLabel("Find an item").fill(item);
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("row", { name: new RegExp(item) })).toBeVisible();
}

test("staff counts a shelf from the dashboard and the ledger takes the adjustment", async ({ page, browser }) => {
  const item = `Count Flour ${Date.now()}`;
  await ownerStocksAnItem(browser, item, "10");

  await signIn(page, "staff@roma.com", "staff1234");
  await page.goto("/dashboard/inventory");
  await page.getByRole("link", { name: "Stock counts" }).click();
  await expect(page.getByRole("heading", { name: "Stock counts", exact: true })).toBeVisible();

  // The option names its branch: every branch has a "Kitchen".
  await page.getByLabel("Storage location").selectOption({ label: "Main Branch — Kitchen · kitchen" });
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
  // Back to the list and in again through the helper, which copes with a count
  // an earlier run left open and with a sheet longer than one page.
  await page.goto("/dashboard/inventory/counts");
  await openKitchenCountOn(page, item);

  const row = page.getByRole("row", { name: new RegExp(item) });
  const counted = page.getByLabel(`Counted quantity for ${item}`);
  // Columns: item, unit, system, moved since, counted, variance.
  // System figure 10, recorded when the count started; nothing has moved and
  // nothing is counted yet, so there is no variance to show.
  await expect(row.getByRole("cell").nth(2)).toHaveText(/^10\s*as of/);
  await expect(row.getByRole("cell").nth(3)).toHaveText("—");
  await expect(row.getByRole("cell").nth(5)).toHaveText("—");

  // An unreadable figure is refused by name, and nothing is saved.
  await counted.fill("7,5");
  await expect(row.getByRole("cell").nth(5)).toHaveText("Not a number");
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText(`${item}: enter a number of zero or more, or leave it empty`)).toBeVisible();
  // So is a figure finer than the ledger keeps: refused, not rounded.
  await counted.fill("7.5555");
  await expect(row.getByRole("cell").nth(5)).toHaveText("Max 3 decimals");

  // A decimal typed as text shows its variance as it is typed.
  await counted.fill("7.5");
  await expect(row.getByRole("cell").nth(5)).toHaveText("−2.5");
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText("Progress saved")).toBeVisible();

  // Progress survives leaving the page, and the list shows the count in progress.
  await page.goto("/dashboard/inventory/counts");
  const listed = page.getByRole("row", { name: /Kitchen/ }).filter({ hasText: "In progress" });
  await expect(listed).toBeVisible();
  await listed.getByRole("link", { name: "Continue" }).click();
  await expect(page).toHaveURL(countUrl);
  await page.getByLabel("Find an item").fill(item);
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByLabel(`Counted quantity for ${item}`)).toHaveValue("7.5");

  // Completing first shows what will be posted, over the whole count.
  await page.getByRole("button", { name: "Complete count" }).click();
  const summary = page.getByRole("alertdialog");
  await expect(summary.getByText(/^\d+ of \d+ items counted/)).toBeVisible();
  await expect(summary.getByText("Under (less on the shelf than the system held)")).toBeVisible();
  await summary.getByRole("button", { name: "Complete and post adjustments" }).click();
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

test("stock that moves during a count is flagged until the line is recounted, and a count can be cancelled", async ({ page, browser }) => {
  const item = `Count Sugar ${Date.now()}`;
  await ownerStocksAnItem(browser, item, "10");

  await signIn(page, "staff@roma.com", "staff1234");
  await page.goto("/dashboard/inventory/counts");
  await openKitchenCountOn(page, item);

  const row = page.getByRole("row", { name: new RegExp(item) });
  await page.getByLabel(`Counted quantity for ${item}`).fill("10");
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText("Progress saved")).toBeVisible();

  // A delivery lands after the shelf was counted: the owner receives 5 more.
  const context = await browser.newContext();
  const owner = await context.newPage();
  await signIn(owner, "owner@roma.com", "owner1234");
  await owner.goto("/dashboard/inventory");
  const stockRow = owner.getByRole("row", { name: new RegExp(item) });
  await stockRow.getByRole("button", { name: "Receive" }).click();
  await owner.getByRole("dialog").getByLabel("Quantity").fill("5");
  await owner.getByRole("dialog").getByRole("button", { name: "Receive" }).click();
  await expect(owner.getByText("Stock received")).toBeVisible();
  await context.close();

  // The sheet still shows the figure the count started against, with the movement beside it…
  await page.reload();
  await expect(row.getByRole("cell").nth(2)).toHaveText(/^10\s*as of/);
  await expect(row.getByRole("cell").nth(3)).toHaveText("+5");
  await expect(page.getByText(/\d+ counted items? ha(s|ve) stock movement to review/)).toBeVisible();
  // …and completing is held back until it is dealt with.
  await page.getByRole("button", { name: "Complete count" }).click();
  await expect(page.getByRole("alertdialog").getByText(/stock movement to review/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Complete and post adjustments" })).toHaveCount(0);
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();

  // Recounting takes the system figure again, now, and clears the count.
  await page.getByRole("button", { name: `Recount ${item}` }).click();
  await expect(row.getByRole("cell").nth(2)).toHaveText(/^15\s*as of/);
  await expect(row.getByRole("cell").nth(3)).toHaveText("—");
  await expect(page.getByLabel(`Counted quantity for ${item}`)).toHaveValue("");

  // Cancelling closes the count without touching stock, and frees the location.
  await page.getByRole("button", { name: "Cancel count" }).click();
  await page.getByRole("button", { name: "Cancel the count" }).click();
  await expect(page.getByText("Count cancelled — nothing was posted")).toBeVisible();
  await expect(page.getByText(/^Cancelled /)).toBeVisible();
  await page.goto("/dashboard/inventory");
  await expect(page.getByRole("row", { name: new RegExp(item) }).getByRole("cell").nth(4)).toHaveText("15");
});
