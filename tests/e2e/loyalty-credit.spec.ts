import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { users } from "@/server/auth/schema";
import { customers } from "@/server/customers/schema";
import { registerCustomer } from "@/server/customers/service";
import { getOrderByToken } from "@/server/ordering/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { updateLoyaltyProgram, adjustLoyaltyBalance, getOrderLoyalty } from "@/server/loyalty";

// Requires: `npm run db:seed` (roma, owner@roma.com, the simple "Garlic Bread" starter).
// G13 (#251): a signed-in customer with a verified phone pays part of an order
// with store credit; the order's figures are unchanged and the ledger records
// the spend.

loadEnv({ path: ".env.local" });

const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const RUN = Date.now();
const CUSTOMER = { name: `E2E Credit ${RUN}`, email: `credit-${RUN}@e2e.test`, phone: `012${String(RUN).slice(-8)}`, password: "credit-pass-1" };

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, "owner@roma.com")).limit(1);
  if (!owner) throw new Error("owner@roma.com not found — run `npm run db:seed` first.");
  const actor = { tenantId: tenant.id, actorUserId: owner.id, permissions: ROLE_PERMISSIONS.owner };
  await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
  const c = await registerCustomer(tenant.id, { name: CUSTOMER.name, email: CUSTOMER.email, password: CUSTOMER.password, phone: CUSTOMER.phone });
  // The balance belongs to the handset: an account sees it once the phone is
  // verified (the verification flow itself is covered by customer-accounts).
  await withTenant(tenant.id, (tx) => tx.update(customers).set({ phoneVerifiedAt: new Date() }).where(eq(customers.id, c.id)));
  await adjustLoyaltyBalance(actor, { phone: CUSTOMER.phone, currency: "credit", amount: 5, reason: "e2e goodwill" });
});

test("a signed-in customer pays part of an order with store credit", async ({ page }) => {
  await page.goto(`${STORE}/account`);
  await page.locator('input[name="email"]').fill(CUSTOMER.email);
  await page.locator('input[name="password"]').fill(CUSTOMER.password);
  await page.locator("form").getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByTestId("account-loyalty")).toContainText("5.00");

  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await page.getByRole("button", { name: "Pickup" }).click();

  await page.getByLabel(/Use my store credit/).check();
  await expect(page.getByText("Store credit", { exact: true })).toBeVisible();
  await expect(page.getByText("To pay")).toBeVisible();
  await page.getByRole("button", { name: /Place order/ }).click();
  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });

  const token = new URL(page.url()).pathname.split("/").pop()!;
  const tenant = (await getTenantBySlug(SLUG))!;
  const order = await getOrderByToken(tenant.id, token);
  expect(order).not.toBeNull();
  const spent = await getOrderLoyalty(tenant.id, order!.id);
  expect(spent.creditSpentMinor).toBe(500);
});
