import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq, and } from "drizzle-orm";
// Static imports only — see offline-payment.spec.ts for why.
import { db } from "@/db/client";
import { users, userRoles, roles } from "@/server/auth/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { connectGateway, disconnectGateway, getGatewaySummary } from "@/server/payments/gateway/config";
import { getDepositPolicy, saveDepositPolicy } from "@/server/payments/deposits/policy";

/**
 * #232 — a 20% deposit paid by card through the FAKE gateway (no network), end
 * to end: the checkout shows the deposit and the balance, the gateway is asked
 * for the deposit only, and the order page shows the deposit paid and the
 * balance due on pickup.
 *
 * Run (the dev server inherits the env):
 *   PAYMENT_GATEWAY_FAKE=1 PAYMENT_CREDENTIALS_KEY=$(openssl rand -base64 32) \
 *     npx playwright test tests/e2e/deposit-payment.spec.ts
 * Requires `npm run db:seed` (tenant "roma") and roma open now.
 */
loadEnv({ path: ".env.local" });

const SLUG = "roma";
let tenantId = "";
let ownerId = "";
let previousPolicy: Awaited<ReturnType<typeof getDepositPolicy>> = null;

test.beforeAll(async () => {
  test.skip(process.env.PAYMENT_GATEWAY_FAKE !== "1" || !process.env.PAYMENT_CREDENTIALS_KEY, "needs PAYMENT_GATEWAY_FAKE=1 and PAYMENT_CREDENTIALS_KEY");
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  const [owner] = await db.select({ id: users.id }).from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id)).innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(users.tenantId, tenantId), eq(roles.key, "owner"))).limit(1);
  if (!owner) throw new Error("roma has no owner user");
  ownerId = owner.id;
  previousPolicy = await getDepositPolicy(tenantId);
  if (await getGatewaySummary(tenantId)) await disconnectGateway({ tenantId, userId: ownerId });
  await connectGateway({ tenantId, userId: ownerId }, {
    provider: "fake", mode: "live", secretKey: "fake-secret", publicKey: "pk_fake", apiKey: "fake-api", hmacSecret: "fake-hmac-secret",
    cardIntegrationId: "1", walletIntegrationId: "2",
  });
  await saveDepositPolicy({ tenantId, userId: ownerId }, { enabled: true, percent: 20, minOrderTotal: null, appliesToPickup: true, appliesToDelivery: true });
});

test.afterAll(async () => {
  if (!tenantId || !ownerId) return;
  await saveDepositPolicy({ tenantId, userId: ownerId }, previousPolicy ?? { enabled: false, percent: 20, minOrderTotal: null, appliesToPickup: true, appliesToDelivery: true });
  if (await getGatewaySummary(tenantId)) await disconnectGateway({ tenantId, userId: ownerId });
});

test("a 20% deposit paid by card leaves the balance due on pickup", async ({ page }) => {
  await page.goto(`http://${SLUG}.serveos.localhost:3000/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  await page.getByRole("button", { name: /pickup/i }).click();
  await page.locator("#co-name").fill("E2E Deposit Payer");
  await page.locator("#co-phone").fill("01012345678");

  // A deposit applies: cash on delivery is not offered, and the breakdown says what is paid now.
  await expect(page.locator("#co-payment option[value=cash]")).toHaveCount(0);
  await expect(page.getByText("Deposit to pay now")).toBeVisible();
  await expect(page.getByText("Balance due on pickup")).toBeVisible();

  await page.locator("#co-payment").selectOption("card");
  await page.locator("#co-payer-email, #co-email").first().fill("e2e-deposit@example.com");
  await page.getByRole("button", { name: /Place order and pay/ }).click();
  await expect(page.getByRole("heading", { name: /Fake payment/ })).toBeVisible();
  await page.getByRole("button", { name: "Pay (test)" }).click();

  await expect(page).toHaveURL(/\/order\//);
  // #232 review: the deposit is paid online, not the order — never "Paid online" while a balance is due.
  await expect(page.getByTestId("online-payment")).toHaveAttribute("data-state", "deposit_paid");
  await expect(page.getByTestId("online-payment")).toContainText("Deposit paid online");
  await expect(page.getByText("Deposit paid", { exact: true })).toBeVisible();
  await expect(page.getByText("Balance due on pickup")).toBeVisible();
});
