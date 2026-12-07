import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrderByToken } from "@/server/ordering/service";
import { saveCheckoutField, checkoutFields } from "@/server/checkout-config";
import { listBranches, importDefaultAreas, deleteDeliveryArea, listDeliveryAreas, updateDeliveryArea } from "@/server/branches/service";
import { deliveryGovernorates } from "@/server/branches/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";

// Requires: `npm run db:seed` (roma, owner@roma.com / owner1234, "Garlic Bread").
// G4 (#226): a merchant adds a required second phone and reorders it without a
// deploy; a shopper picks a governorate, then an area, and sees that area's fee.
// Leaves roma as it found it (other specs label-match "Phone" and the area list).

loadEnv({ path: ".env.local" });
const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const audit = { fingerprint: emptyFingerprint() };
let tenantId = "";
let branchId = "";
const createdAreaIds: string[] = [];

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  branchId = (await listBranches(tenantId))[0].id;
});

test.afterAll(async () => {
  await withTenant(tenantId, (tx) => tx.delete(checkoutFields).where(eq(checkoutFields.tenantId, tenantId)));
  for (const id of createdAreaIds) await deleteDeliveryArea(tenantId, id, audit);
  await withTenant(tenantId, (tx) => tx.delete(deliveryGovernorates).where(eq(deliveryGovernorates.code, "EG-PTS")));
});

async function toCheckout(page: Page) {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
}

test("a merchant adds a required second phone and moves it above the notes; the checkout enforces it", async ({ page }) => {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.goto("/dashboard/settings/checkout");
  const card = page.getByTestId("checkout-field-phone2");
  await card.getByLabel("Show at checkout").check();
  await card.getByLabel("Required").check();
  await card.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Checkout field saved")).toBeVisible();
  await card.getByRole("button", { name: "Move phone2 up" }).click();
  await expect(page.getByText("Moved up")).toBeVisible();

  await toCheckout(page);
  await page.getByRole("button", { name: "Pickup" }).click();
  const ids = await page.locator("input[id^='co-']").evaluateAll((els) => els.map((e) => e.id));
  expect(ids.indexOf("co-field-phone2")).toBeGreaterThan(ids.indexOf("co-phone"));
  expect(ids.indexOf("co-field-phone2")).toBeLessThan(ids.indexOf("co-notes"));

  await page.getByPlaceholder("Name").fill("E2E Second Phone");
  await page.locator("#co-phone").fill("01000000000");
  await page.getByRole("button", { name: /Place order/ }).click();
  await expect(page.getByText("Please fill in: Second phone")).toBeVisible();

  await page.locator("#co-field-phone2").fill("01111111111");
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });
  const order = await getOrderByToken(tenantId, new URL(page.url()).pathname.split("/").pop()!);
  expect(order?.checkoutAnswers).toEqual([{ key: "phone2", labelEn: "Second phone", labelAr: "رقم هاتف آخر", value: "01111111111" }]);
});

test("a shopper picks the governorate, then the area, and sees that area's fee", async ({ page }) => {
  // The merchant switches the second phone back off first, so this flow is the store's default form.
  await saveCheckoutField(tenantId, { key: "phone2", active: false, required: false }, audit);
  const before = new Set((await listDeliveryAreas(tenantId, branchId)).map((a) => a.id));
  await importDefaultAreas(tenantId, branchId, { codes: ["EG-PTS"], deliveryFee: "20", minOrderAmount: "0", etaMinutes: 30 }, audit);
  for (const a of await listDeliveryAreas(tenantId, branchId)) if (!before.has(a.id)) createdAreaIds.push(a.id);
  const fouad = (await listDeliveryAreas(tenantId, branchId)).find((a) => a.nameEn === "Port Fouad")!;
  await updateDeliveryArea(tenantId, fouad.id, { deliveryFee: "35" }, audit);

  await toCheckout(page);
  await page.getByRole("button", { name: "Delivery" }).click();
  await expect(page.locator("#co-area")).toBeDisabled();
  await page.locator("#co-governorate").selectOption({ label: "Port Said" });
  await page.locator("#co-area").selectOption(fouad.id);
  await expect(page.locator("#co-area option:checked")).toContainText("Port Fouad");
  await expect(page.locator("#co-area option:checked")).toContainText("35");
});
