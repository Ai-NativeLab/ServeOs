import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts for why a dynamic
// `import("@/…")` inside a test body does not work under Playwright.
import { getTenantBySlug } from "@/server/tenancy";
import { listBranches } from "@/server/branches/service";
import { getPublishedMenu, getProduct } from "@/server/catalog/service";
import { placeOrder } from "@/server/ordering/service";
import { BranchNotAcceptingOrdersError } from "@/server/ordering/errors";

// G7 order operations (#227): search, bulk status change, staff notes,
// assignment, edit, print, export and the WhatsApp link, through the real
// dashboard. Requires `npm run db:seed` (tenant "roma", owner + staff users,
// an active branch, published products).
loadEnv({ path: ".env.local" });

const SLUG = "roma";
// Unique per run: the dev DB accumulates orders across runs, and every lookup
// below is by this name.
const RUN = Date.now();
const NAME = `G7 Customer ${RUN}`;

let tenantId = "";
let branchId = "";
let productId = "";
const orderIds: string[] = [];

test.describe.configure({ mode: "serial" });

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}
const asOwner = (page: Page) => login(page, "owner@roma.com", "owner1234");
const asStaff = (page: Page) => login(page, "staff@roma.com", "staff1234");

/**
 * Places an order as if at an hour the branch is open. The suite runs at any
 * time of day and the seeded branch keeps opening hours; `now` only feeds
 * placeOrder's "is the branch taking orders" check — the order itself is still
 * stamped with the real time, so it sorts first in the list.
 */
async function place(customerName: string) {
  const base = new Date();
  base.setUTCMinutes(0, 0, 0);
  let lastError: unknown;
  for (let h = 0; h < 48; h += 3) {
    try {
      const res = await placeOrder(tenantId, {
        branchId, fulfillmentType: "pickup", customerName, customerPhone: "01012345678",
        notes: "customer-visible note",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        now: new Date(base.getTime() + h * 3_600_000),
      });
      return res.orderId;
    } catch (e) {
      if (!(e instanceof BranchNotAcceptingOrdersError)) throw e;
      lastError = e;
    }
  }
  throw lastError;
}

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  const branches = await listBranches(tenant.id);
  if (branches.length === 0) throw new Error(`Tenant "${SLUG}" has no branch — run \`npm run db:seed\` first.`);
  branchId = branches[0].id;
  const menu = await getPublishedMenu(tenant.id, branchId);
  for (const candidate of menu.categories.flatMap((c) => c.products)) {
    if (candidate.variants.length > 0 || candidate.unitOfMeasure || candidate.requiresPrescription) continue;
    const full = await getProduct(tenant.id, candidate.id);
    if (full.modifierGroups.every((g) => !g.required)) { productId = candidate.id; break; }
  }
  if (!productId) throw new Error(`Tenant "${SLUG}" has no simple published product — run \`npm run db:seed\` first.`);
  orderIds.push(await place(`${NAME} A`), await place(`${NAME} B`), await place(`${NAME} C`));
});

test("search finds orders by customer name, server-side, and the status tabs narrow them", async ({ page }) => {
  await asOwner(page);
  await page.goto("/dashboard/orders");
  await expect(page.getByRole("tab", { name: "All" })).toBeVisible();

  await page.getByPlaceholder("Customer name, phone or order number").fill(NAME);
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page).toHaveURL(/q=G7/);
  const table = page.locator("table");
  await expect(table.getByText(`${NAME} A`)).toBeVisible();
  await expect(table.getByText(`${NAME} B`)).toBeVisible();
  await expect(table.getByText(`${NAME} C`)).toBeVisible();

  // A term nobody has matches nothing, and says so.
  await page.goto(`/dashboard/orders?q=${encodeURIComponent(`no-such-customer-${RUN}`)}`);
  await expect(page.getByText("No orders match")).toBeVisible();

  // The Ready tab keeps the search term and adds the status set.
  await page.goto(`/dashboard/orders?q=${encodeURIComponent(NAME)}`);
  await page.getByRole("tab", { name: "Ready" }).click();
  await expect(page).toHaveURL(/status=ready|view=ready/);
  await expect(page.getByText("No orders match")).toBeVisible();
});

test("bulk confirm reports which orders moved and which were refused, and why", async ({ page }) => {
  await asOwner(page);
  // Order C is confirmed first, so "Confirm" on all three must refuse it.
  await page.goto(`/dashboard/orders/${orderIds[2]}`);
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Order marked confirmed")).toBeVisible();

  await page.goto(`/dashboard/orders?q=${encodeURIComponent(NAME)}`);
  const table = page.locator("table");
  await table.getByRole("checkbox", { name: "Select all orders on this page" }).check();
  const bar = page.getByRole("region", { name: "Bulk actions" });
  await expect(bar.getByText("3 selected")).toBeVisible();
  await bar.getByRole("button", { name: "Confirm", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Bulk update finished")).toBeVisible();
  await expect(dialog.getByText("2 updated, 1 not changed.")).toBeVisible();
  await expect(dialog.getByTestId("bulk-refused")).toContainText(/Can't change status from confirmed to confirmed/);
});

test("a staff note, an assignee, the WhatsApp link and both print pages on one order", async ({ page }) => {
  await asOwner(page);
  await page.goto(`/dashboard/orders/${orderIds[0]}`);

  // Staff note.
  await page.getByLabel("New staff note").fill("Call before delivery — internal");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByRole("list", { name: "Staff notes" })).toContainText("Call before delivery — internal");

  // Assign to the first team member offered, then see it on the list.
  const assignee = page.getByLabel("Assigned to");
  const firstStaff = await assignee.locator("option").nth(1).textContent();
  await assignee.selectOption({ index: 1 });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Assignment updated")).toBeVisible();

  // WhatsApp click-to-chat: the customer's number in international form, the order named.
  const wa = page.getByRole("link", { name: "Message on WhatsApp" });
  await expect(wa).toHaveAttribute("href", /^https:\/\/wa\.me\/201012345678\?text=.*%23\d+/);

  // Invoice: a printable document, without the staff note.
  await page.getByRole("link", { name: "Invoice" }).click();
  await expect(page).toHaveURL(/\/print\/invoice$/);
  const invoice = page.locator("#print-area");
  await expect(invoice).toContainText(`${NAME} A`);
  await expect(invoice).not.toContainText("Call before delivery");
  await expect(page.getByRole("button", { name: /Print|طباعة/ })).toBeVisible();
  // In print, only the document is visible: the dashboard chrome is hidden.
  await page.emulateMedia({ media: "print" });
  await expect(invoice).toBeVisible();
  await expect(page.locator("aside")).toBeHidden();
  await page.emulateMedia({ media: "screen" });

  // Packing slip: the customer's own note, no staff note.
  await page.goto(`/dashboard/orders/${orderIds[0]}/print/packing-slip`);
  const slip = page.locator("#print-area");
  await expect(slip).toContainText("customer-visible note");
  await expect(slip).not.toContainText("Call before delivery");

  // Back on the list: the assignee column and the assignee filter.
  await page.goto(`/dashboard/orders?q=${encodeURIComponent(`${NAME} A`)}`);
  const name = (firstStaff ?? "").replace(" (you)", "").trim();
  await expect(page.locator("table")).toContainText(name);
});

test("an owner edits a pending order: quantity, totals and history", async ({ page }) => {
  const orderId = await place(`${NAME} Edit`);
  await asOwner(page);
  await page.goto(`/dashboard/orders/${orderId}`);
  await page.getByRole("link", { name: "Edit order" }).click();
  await expect(page).toHaveURL(/\/edit$/);

  await page.getByRole("spinbutton", { name: /^Quantity for / }).fill("3");
  await page.getByRole("button", { name: "Save changes" }).click();

  await expect(page).toHaveURL(new RegExp(`/dashboard/orders/${orderId}$`));
  await expect(page.getByText("Order updated")).toBeVisible();
  const history = page.getByRole("list", { name: "Order history" });
  await expect(history).toContainText("Edited by");
  await expect(history).toContainText(": 1 → 3");
});

test("a POS sale offers no edit and cannot be bulk-selected", async ({ page }) => {
  const base = new Date();
  base.setUTCMinutes(0, 0, 0);
  let tillSale = "";
  for (let h = 0; h < 48 && !tillSale; h += 3) {
    try {
      tillSale = (await placeOrder(tenantId, {
        branchId, fulfillmentType: "pickup", customerName: `${NAME} Till`, customerPhone: "000000000", channel: "pos",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }], now: new Date(base.getTime() + h * 3_600_000),
      })).orderId;
    } catch (e) {
      if (!(e instanceof BranchNotAcceptingOrdersError)) throw e;
    }
  }
  await asOwner(page);
  await page.goto(`/dashboard/orders/${tillSale}`);
  await expect(page.getByText(`${NAME} Till`).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Edit order" })).toHaveCount(0);

  await page.goto(`/dashboard/orders?q=${encodeURIComponent(`${NAME} Till`)}`);
  await expect(page.locator("table").getByRole("checkbox", { name: /is a POS sale/ })).toBeDisabled();
});

test("the export downloads the filtered list as CSV with a byte-order mark", async ({ page }) => {
  await asOwner(page);
  await page.goto(`/dashboard/orders?q=${encodeURIComponent(NAME)}`);
  const link = page.getByRole("link", { name: /Export these orders \(CSV\)/ });
  await expect(link).toHaveAttribute("href", /\/api\/dashboard\/orders\/export\?q=/);

  const res = await page.request.get(`/api/dashboard/orders/export?q=${encodeURIComponent(NAME)}`);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("text/csv; charset=utf-8");
  expect(res.headers()["content-disposition"]).toMatch(/attachment; filename="orders-.*\.csv"/);
  const body = await res.body();
  expect([...body.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const text = body.toString("utf8");
  expect(text).toContain("Order number,Placed at,Status");
  expect(text).toContain(`${NAME} A`);
  expect(text).not.toContain("Call before delivery");
});

test("staff can annotate but cannot edit or export", async ({ page }) => {
  await asStaff(page);
  await page.goto(`/dashboard/orders/${orderIds[1]}`);
  await expect(page.getByLabel("New staff note")).toBeVisible();
  await expect(page.getByRole("link", { name: "Edit order" })).toHaveCount(0);

  await page.goto(`/dashboard/orders/${orderIds[1]}/edit`);
  await expect(page).toHaveURL(/\/dashboard\/denied\?permission=orders%3Aedit/);

  await page.goto("/dashboard/orders");
  await expect(page.getByRole("link", { name: /Export .* \(CSV\)/ })).toHaveCount(0);
  const res = await page.request.get("/api/dashboard/orders/export");
  expect(res.status()).toBe(403);
});
