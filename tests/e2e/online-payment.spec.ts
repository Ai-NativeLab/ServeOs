import { test, expect } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { eq, and } from "drizzle-orm";
// Static imports only — see offline-payment.spec.ts for why.
import { db } from "@/db/client";
import { users, userRoles, roles } from "@/server/auth/schema";
import { getTenantBySlug } from "@/server/tenancy";
import { connectGateway, disconnectGateway, getGatewaySummary } from "@/server/payments/gateway/config";

/**
 * #49 — online card payment end to end, against the FAKE gateway (no network,
 * no Paymob account). The fake's hosted page is /api/payments/fake-checkout,
 * which exists only when PAYMENT_GATEWAY_FAKE=1 and never in production; its
 * "Pay" button delivers a signed callback through the REAL webhook path.
 *
 * Run (the dev server inherits the env):
 *   PAYMENT_GATEWAY_FAKE=1 PAYMENT_CREDENTIALS_KEY=$(openssl rand -base64 32) \
 *     npx playwright test tests/e2e/online-payment.spec.ts
 * Requires `npm run db:seed` (tenant "roma") and roma open now
 * (`scripts/ci-e2e-hours.ts`).
 */
loadEnv({ path: ".env.local" });

const SLUG = "roma";
let tenantId = "";
let ownerId = "";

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
  if (await getGatewaySummary(tenantId)) await disconnectGateway({ tenantId, userId: ownerId });
  await connectGateway({ tenantId, userId: ownerId }, {
    // Live: a test-mode store offers shoppers no online payment (#49 review). The fake provider never exists in production.
    provider: "fake", mode: "live", secretKey: "fake-secret", publicKey: "pk_fake", apiKey: "fake-api", hmacSecret: "fake-hmac-secret",
    cardIntegrationId: "1", walletIntegrationId: "2",
  });
});

test.afterAll(async () => {
  if (tenantId && ownerId && (await getGatewaySummary(tenantId))) await disconnectGateway({ tenantId, userId: ownerId });
});

async function checkoutWithCard(page: import("@playwright/test").Page) {
  await page.goto(`http://${SLUG}.serveos.localhost:3000/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();
  await page.getByRole("button", { name: /pickup/i }).click();
  await page.locator("#co-name").fill("E2E Online Payer");
  await page.locator("#co-phone").fill("01012345678");
  await page.locator("#co-payment").selectOption("card");
  await page.locator("#co-payer-email, #co-email").first().fill("e2e-payer@example.com");
  await page.getByRole("button", { name: /Place order and pay/ }).click();
  await expect(page.getByRole("heading", { name: /Fake payment/ })).toBeVisible();
}

test("a card payment confirmed by the gateway marks the order paid", async ({ page }) => {
  await checkoutWithCard(page);
  await page.getByRole("button", { name: "Pay (test)" }).click();
  await expect(page).toHaveURL(/\/order\//);
  await expect(page.getByTestId("online-payment")).toHaveAttribute("data-state", "paid");
  await expect(page.getByText("Paid online")).toBeVisible();
});

test("a declined payment leaves the order waiting, and Pay now opens a new payment for the same order", async ({ page }) => {
  await checkoutWithCard(page);
  await page.getByRole("button", { name: "Decline (test)" }).click();
  await expect(page).toHaveURL(/\/order\//);
  const panel = page.getByTestId("online-payment");
  await expect(panel).toHaveAttribute("data-state", "awaiting");
  await page.getByRole("button", { name: "Pay now" }).click();
  await expect(page.getByRole("heading", { name: /Fake payment/ })).toBeVisible();
  await page.getByRole("button", { name: "Pay (test)" }).click();
  await expect(page.getByTestId("online-payment")).toHaveAttribute("data-state", "paid");
});
