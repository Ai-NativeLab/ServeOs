import { test, expect, type Page } from "@playwright/test";

// Requires: `npm run db:seed` (roma) and `npm run demo:seed -- --trade=pharmacy`
// (owner@demo-pharmacy.serveos.com / demo1234, slug demo-pharmacy).

async function signIn(page: Page, slug: string, email: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(slug);
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test("a pharmacy owner appoints a pharmacist, who can then reach prescription review", async ({ page, browser }) => {
  const stamp = Date.now();
  const name = `Dr Hana ${stamp}`;
  const email = `hana-${stamp}@demo-pharmacy.test`;

  await signIn(page, "demo-pharmacy", "owner@demo-pharmacy.serveos.com", "demo1234");
  await page.goto("/dashboard/settings/staff");
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Temporary password").fill("pharma1234");
  await page.getByLabel("Role", { exact: true }).selectOption({ label: "Pharmacist" });
  await page.getByRole("button", { name: "Add staff" }).click();
  await expect(page.getByText("Staff member added")).toBeVisible();
  await expect(page.getByLabel(`Role for ${name}`)).toHaveValue("pharmacist");

  // The appointee signs in on their own session.
  const context = await browser.newContext();
  const theirs = await context.newPage();
  await signIn(theirs, "demo-pharmacy", email, "pharma1234");
  await theirs.locator("aside").getByRole("link", { name: "Prescriptions", exact: true }).click();
  await expect(theirs.getByRole("heading", { name: "Prescription review" })).toBeVisible();
  // …and holds nothing administrative: staff settings turns them away.
  await theirs.goto("/dashboard/settings/staff");
  await expect(theirs).toHaveURL(/\/dashboard\/denied/);
  await context.close();
});

test("an existing staff member can be made a pharmacist from the staff table", async ({ page }) => {
  const stamp = Date.now();
  const name = `Omar ${stamp}`;

  await signIn(page, "demo-pharmacy", "owner@demo-pharmacy.serveos.com", "demo1234");
  await page.goto("/dashboard/settings/staff");
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(`omar-${stamp}@demo-pharmacy.test`);
  await page.getByLabel("Temporary password").fill("staff12345");
  await page.getByRole("button", { name: "Add staff" }).click();
  await expect(page.getByText("Staff member added")).toBeVisible();

  const role = page.getByLabel(`Role for ${name}`);
  await expect(role).toHaveValue("staff");
  await role.selectOption({ label: "Pharmacist" });
  await page.getByRole("row", { name: new RegExp(name) }).getByRole("button", { name: "Update" }).click();
  await expect(page.getByText("Role updated")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(`Role for ${name}`)).toHaveValue("pharmacist");
});

test("a restaurant is not offered the pharmacist role", async ({ page }) => {
  await signIn(page, "roma", "owner@roma.com", "owner1234");
  await page.goto("/dashboard/settings/staff");
  const options = page.getByLabel("Role", { exact: true }).locator("option");
  await expect(options).toHaveText(["Manager", "Staff"]);
});
