import { test, expect, type Page } from "@playwright/test";
import { config as loadEnv } from "dotenv";
import { and, eq } from "drizzle-orm";
// Static imports only (see offline-payment.spec.ts): Playwright transpiles and
// resolves "@/…" for the statically reachable graph, and none of these modules
// touch the database until first used.
import { withTenant } from "@/db/with-tenant";
import { getTenantBySlug } from "@/server/tenancy";
import { listBranches } from "@/server/branches/service";
import { getPublishedMenu, getProduct } from "@/server/catalog/service";
import { FakeEmailProvider } from "@/server/email";
import { EmailOtpProvider } from "@/server/auth/otp";
import { customers } from "@/server/customers/schema";
import { requestPasswordReset } from "@/server/customers/password-reset";
import { sendEmailVerification } from "@/server/customers/email-verification";
import { startPhoneVerification } from "@/server/customers/phone-verification";

// Playwright is its own process; the app's database URL has to be loaded here
// too. Both processes share one database, so what this file does through the
// services is immediately visible to the running app.
loadEnv({ path: ".env.local" });

/**
 * R7 — a customer recovers an account alone; a merchant finds any past buyer
 * by phone and sees what they ordered.
 *
 * HOW THE EMAILS ARE READ. The app under test sends through its configured
 * provider, whose outbox lives inside the server process and cannot be read
 * from here. So each flow first drives the real form (and asserts what the
 * customer is told), then asks the SAME service for the SAME kind of message
 * with an in-memory provider, and follows the link / types the code out of
 * that email. Nothing is inserted behind the app's back and no token is
 * forged: the link is one the server issued.
 *
 * Requires `npm run db:seed` (tenant "roma", owner@roma.com / owner1234), and
 * a server that can send mail without sending mail: EMAIL_PROVIDER=fake.
 */

const ROOT = "http://localhost:3000";
const STORE = "http://roma.serveos.localhost:3000";
const SLUG = "roma";

// Unique per run: the dev database keeps earlier runs' customers and orders.
const RUN = Date.now();
const CUSTOMER = { name: `E2E Recover ${RUN}`, email: `recover-${RUN}@e2e.test`, phone: `010${String(RUN).slice(-8)}` };
const OLD_PASSWORD = "old-password-1";
const NEW_PASSWORD = "new-password-2";
const GUEST = { name: `E2E Guest ${RUN}`, national: `011${String(RUN).slice(-8)}` };

test.describe.configure({ mode: "serial" });

let tenantId = "";
let branchId = "";
let productId = "";

test.beforeAll(async () => {
  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  const branches = await listBranches(tenant.id);
  if (branches.length === 0) throw new Error(`Tenant "${SLUG}" has no branch — run \`npm run db:seed\` first.`);
  branchId = branches[0].id;
  // A product with no required modifier group, so an order needs no choices.
  const menu = await getPublishedMenu(tenant.id, branchId);
  for (const candidate of menu.categories.flatMap((c) => c.products)) {
    const full = await getProduct(tenant.id, candidate.id);
    if (full.modifierGroups.every((g) => !g.required)) { productId = candidate.id; break; }
  }
  if (!productId) throw new Error(`Tenant "${SLUG}" has no published product without a required modifier group.`);
});

async function customerId(): Promise<string> {
  const [row] = await withTenant(tenantId, (tx) => tx.select({ id: customers.id }).from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.email, CUSTOMER.email))));
  if (!row) throw new Error("the e2e customer was not registered");
  return row.id;
}

const linkIn = (html: string, page: "reset" | "verify") => {
  const m = new RegExp(`http://[^"<\\s]+/account/${page}\\?token=[A-Za-z0-9._-]+`).exec(html);
  if (!m) throw new Error(`no ${page} link in the email`);
  return m[0];
};

async function signIn(page: Page, password: string) {
  await page.goto(`${STORE}/account`);
  await page.locator('input[name="email"]').fill(CUSTOMER.email);
  await page.locator('input[name="password"]').fill(password);
  await page.locator("form").getByRole("button", { name: "Sign in" }).click();
}

async function ownerSignIn(page: Page) {
  await page.goto(`${ROOT}/login`);
  await page.getByPlaceholder("e.g. roma").fill("roma");
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);
}

test("a new account works straight away and shows that its email is not confirmed yet", async ({ page }) => {
  await page.goto(`${STORE}/account`);
  await page.getByRole("button", { name: "Create account" }).first().click();
  await page.locator('input[name="name"]').fill(CUSTOMER.name);
  await page.locator('input[name="email"]').fill(CUSTOMER.email);
  await page.locator('input[name="phone"]').fill(CUSTOMER.phone);
  await page.locator('input[name="password"]').fill(OLD_PASSWORD);
  await page.locator("form").getByRole("button", { name: "Create account" }).click();

  // Signed in and usable with nothing confirmed.
  await expect(page.getByRole("heading", { name: "Your orders" })).toBeVisible();
  const emailRow = page.getByTestId("email-verification");
  await expect(emailRow.getByText("Your email isn't confirmed yet. You can keep ordering as usual.")).toBeVisible();
  // The phone comes second: no code is sent from an account whose email nobody has confirmed.
  const phoneRow = page.getByTestId("phone-verification");
  await expect(phoneRow.getByText("Confirm your email address first, then you can confirm your phone number.")).toBeVisible();
  await expect(phoneRow.getByRole("button", { name: "Send me a code" })).toBeDisabled();

  // The resend the page offers really sends.
  await emailRow.getByRole("button", { name: "Resend confirmation email" }).click();
  await expect(emailRow.getByText("Confirmation email sent. Check your inbox.")).toBeVisible();
});

test("the customer confirms their email from the link, by pressing a button", async ({ page }) => {
  const inbox = new FakeEmailProvider();
  expect(await sendEmailVerification(tenantId, await customerId(), { ip: null, locale: "en", provider: inbox })).toEqual({ ok: true });
  const link = linkIn(inbox.sent[0].html, "verify");

  await signIn(page, OLD_PASSWORD);
  await expect(page.getByRole("heading", { name: "Your orders" })).toBeVisible();

  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Confirm your email" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm my email" }).click();
  // Told it worked — not that the link (which confirming just spent) is invalid.
  await expect(page.getByRole("status")).toHaveText("Your email address is confirmed. Thank you!");
  await expect(page.getByText(/no longer valid/)).toHaveCount(0);

  await page.getByRole("link", { name: "Go to your account" }).click();
  await expect(page.getByTestId("email-verification").getByText("Email confirmed")).toBeVisible();

  // The link is spent.
  await page.goto(link);
  await expect(page.getByText(/This confirmation link is no longer valid/)).toBeVisible();
});

test("the customer confirms their phone number with a one-time code", async ({ page }) => {
  await signIn(page, OLD_PASSWORD);
  const phoneRow = page.getByTestId("phone-verification");
  await phoneRow.getByRole("button", { name: "Send me a code" }).click();
  await expect(phoneRow.getByText(/We emailed a 6-digit code to r•••@e2e\.test/)).toBeVisible();
  await expect(phoneRow.getByLabel("6-digit code")).toBeVisible();

  // The same request again, a minute "later" (past the resend pause), with an
  // inbox this test can read. It replaces the code the button just sent.
  const inbox = new FakeEmailProvider();
  const started = await startPhoneVerification(tenantId, await customerId(), {
    ip: null, locale: "en", provider: new EmailOtpProvider(inbox), now: new Date(Date.now() + 61_000),
  });
  expect(started.ok).toBe(true);
  const code = />(\d{6})</.exec(inbox.sent[0].html)![1];

  // Coming back to the page later still offers the code box.
  await page.reload();
  await phoneRow.getByLabel("6-digit code").fill(code === "000000" ? "000001" : "000000");
  await phoneRow.getByRole("button", { name: "Confirm number" }).click();
  await expect(phoneRow.getByText("That code isn't right. Check it and try again.")).toBeVisible();

  await phoneRow.getByLabel("6-digit code").fill(code);
  await phoneRow.getByRole("button", { name: "Confirm number" }).click();
  await expect(phoneRow.getByText("Phone number confirmed")).toBeVisible();
});

test("a customer who forgot their password recovers the account alone", async ({ page }) => {
  await page.goto(`${STORE}/account`);
  await page.getByRole("link", { name: "Forgot your password?" }).click();
  await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();

  await page.getByLabel("Email").fill(CUSTOMER.email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists for that email, a reset link is on its way.");

  const inbox = new FakeEmailProvider();
  await requestPasswordReset(tenantId, CUSTOMER.email, { ip: "e2e", locale: "en", provider: inbox });
  expect(inbox.sent).toHaveLength(1);
  const link = linkIn(inbox.sent[0].html, "reset");

  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Choose a new password" })).toBeVisible();
  await page.getByLabel("Password (8+ characters)").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Save new password" }).click();
  // Told it worked — not that the link (which the reset just spent) is invalid.
  await expect(page.getByRole("status")).toHaveText("Your password has been changed. You can sign in with it now.");
  await expect(page.getByText(/no longer valid/)).toHaveCount(0);

  // The old password is dead, the new one works.
  await page.getByRole("link", { name: "Go to sign in" }).click();
  await signIn(page, OLD_PASSWORD);
  await expect(page.getByText("Invalid email or password")).toBeVisible();
  await signIn(page, NEW_PASSWORD);
  await expect(page.getByRole("heading", { name: "Your orders" })).toBeVisible();

  // The link worked once.
  await page.goto(link);
  await expect(page.getByText(/This reset link is no longer valid/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Request a new link" })).toBeVisible();
});

test("asking to reset an address with no account looks exactly the same", async ({ page }) => {
  await page.goto(`${STORE}/account/forgot`);
  await page.getByLabel("Email").fill(`nobody-${RUN}@e2e.test`);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists for that email, a reset link is on its way.");
});

test("the recovery pages read right-to-left in Arabic on an Arabic-default store", async ({ browser }) => {
  // No language cookie: the store's own default (Arabic) decides.
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();

  await page.goto(`${STORE}/account`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await page.getByRole("link", { name: "نسيت كلمة المرور؟" }).click();
  await expect(page.getByRole("heading", { name: "إعادة تعيين كلمة المرور" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");

  await page.getByLabel("البريد الإلكتروني").fill(`nobody-ar-${RUN}@e2e.test`);
  await page.getByRole("button", { name: "إرسال رابط إعادة التعيين" }).click();
  await expect(page.getByRole("status")).toContainText("خلال 60 دقيقة");

  // A dead link is explained in Arabic too.
  await page.goto(`${STORE}/account/reset?token=not-a-real-link`);
  await expect(page.getByRole("alert").filter({ hasText: "رابط إعادة التعيين لم يعد صالحاً" })).toBeVisible();
  await page.goto(`${STORE}/account/verify?token=not-a-real-link`);
  await expect(page.getByRole("alert").filter({ hasText: "رابط التأكيد لم يعد صالحاً" })).toBeVisible();
  await context.close();
});

test("a merchant finds a past guest buyer by phone and sees what they ordered", async ({ page, request }) => {
  // The same person checks out twice without an account, typing the number two ways.
  for (const phone of [GUEST.national, `+20${GUEST.national.slice(1)}`]) {
    const res = await request.post(`${ROOT}/api/orders`, {
      data: {
        slug: SLUG, branchId, fulfillmentType: "pickup", customerName: GUEST.name, customerPhone: phone,
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      },
    });
    expect(res.status()).toBe(201);
  }

  await ownerSignIn(page);
  await page.goto(`${ROOT}/dashboard/customers`);
  await expect(page.getByRole("heading", { name: "Customers" })).toBeVisible();

  // Typed a third way, with spaces.
  const spaced = `${GUEST.national.slice(0, 3)} ${GUEST.national.slice(3, 7)} ${GUEST.national.slice(7)}`;
  await page.getByRole("searchbox", { name: "Search customers" }).fill(spaced);
  await page.getByRole("button", { name: "Search" }).click();

  const row = page.getByRole("row").filter({ hasText: GUEST.name });
  await expect(row).toHaveCount(1);
  await expect(row.getByText("Guest", { exact: true })).toBeVisible();
  await expect(page.getByText("Showing 1–1 of 1")).toBeVisible();

  await row.getByRole("link", { name: GUEST.name }).click();
  await expect(page.getByRole("heading", { name: GUEST.name })).toBeVisible();
  await expect(page.getByText("Guest — no account")).toBeVisible();
  // Both orders, whichever way the number was typed, each opening its own page.
  await expect(page.getByRole("link", { name: /^#\d+$/ })).toHaveCount(2);
  // The number is not in the address bar.
  expect(page.url()).not.toContain(GUEST.national.slice(1));

  await page.getByRole("link", { name: /^#\d+$/ }).first().click();
  await expect(page).toHaveURL(/\/dashboard\/orders\/[0-9a-f-]{36}$/);
  await expect(page.getByText(GUEST.name)).toBeVisible();
});

test("a merchant disables a registered customer, who can then no longer sign in — and enables them again", async ({ page, browser }) => {
  await ownerSignIn(page);
  await page.goto(`${ROOT}/dashboard/customers?q=${encodeURIComponent(CUSTOMER.email)}`);
  const row = page.getByRole("row").filter({ hasText: CUSTOMER.name });
  await expect(row.getByText("Account", { exact: true })).toBeVisible();
  await row.getByRole("link", { name: CUSTOMER.name }).click();

  await expect(page.getByText("Active account")).toBeVisible();
  await expect(page.getByText("Email confirmed", { exact: true })).toBeVisible();
  // The emailed code is shown to the merchant as what it is — never as "verified".
  await expect(page.getByText("Confirmed by account holder via emailed code — not proof of the handset")).toBeVisible();
  await expect(page.getByText(/Phone verified/)).toHaveCount(0);
  await page.getByRole("button", { name: "Disable account" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Disable account" }).click();
  await expect(page.getByText("Disabled account")).toBeVisible();

  // The shopper, in their own browser, is locked out.
  const shopper = await (await browser.newContext({
    storageState: { cookies: [{ name: "serveos-locale", value: "en", domain: ".serveos.localhost", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" }], origins: [] },
  })).newPage();
  await signIn(shopper, NEW_PASSWORD);
  await expect(shopper.getByText("Invalid email or password")).toBeVisible();

  await page.getByRole("button", { name: "Enable account" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Enable account" }).click();
  await expect(page.getByText("Active account")).toBeVisible();
  await signIn(shopper, NEW_PASSWORD);
  await expect(shopper.getByRole("heading", { name: "Your orders" })).toBeVisible();
  await shopper.context().close();
});
