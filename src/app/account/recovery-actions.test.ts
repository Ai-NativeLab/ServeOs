import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { customers, customerTokens } from "@/server/customers/schema";
import { LOGIN_FAILURES_PER_ACCOUNT, REGISTRATION_PER_IP_HOURLY } from "@/server/customers/limits";
import { authenticateCustomer, registerCustomer } from "@/server/customers/service";
import { CUSTOMER_COOKIE } from "@/server/customers/require-customer";
import type { EmailMessage } from "@/server/email";
import {
  customerRegisterAction, customerLoginAction, customerUpdateProfileAction,
  customerRequestPasswordResetAction, customerResetPasswordAction,
  customerVerifyEmailAction, customerResendVerificationAction,
  customerStartPhoneVerificationAction, customerConfirmPhoneAction,
} from "./actions";

// The storefront flows a customer completes alone: recover a password, confirm
// an email, confirm a phone. Driven through the server actions the forms call,
// with only the framework's request plumbing and the outbound mailbox faked.

const mockState = vi.hoisted(() => ({
  headers: new Map<string, string>(),
  cookies: new Map<string, string>(),
  /** Work the actions deferred until after the response. */
  deferred: [] as Array<() => unknown>,
  outbox: [] as EmailMessage[],
  mailDown: false,
}));

vi.mock("next/headers", () => ({
  headers: async () => ({ get: (k: string) => mockState.headers.get(k.toLowerCase()) ?? null }),
  cookies: async () => ({
    get: (k: string) => (mockState.cookies.has(k) ? { name: k, value: mockState.cookies.get(k)! } : undefined),
    set: (k: string, v: string) => { mockState.cookies.set(k, v); },
    delete: (k: string) => { mockState.cookies.delete(k); },
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => { mockState.deferred.push(fn); } }));
vi.mock("@/server/email", async (original) => ({
  ...(await original<typeof import("@/server/email")>()),
  activeEmailProvider: () => ({
    name: "test-outbox",
    send: async (message: EmailMessage) => {
      if (mockState.mailDown) throw new Error("provider down");
      mockState.outbox.push(message);
      return { providerMessageId: `m${mockState.outbox.length}` };
    },
  }),
}));

/** Runs what the actions scheduled for after the response, as the framework would. */
async function afterResponse() {
  while (mockState.deferred.length) await mockState.deferred.shift()!();
}

async function seedShop(slug: string, locale: "en" | "ar" = "en") {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant", status: "active" }).returning();
  mockState.headers.set("x-surface", "storefront");
  mockState.headers.set("x-tenant-slug", slug);
  mockState.headers.set("x-locale", locale);
  mockState.headers.set("x-forwarded-for", "203.0.113.9");
  return t.id;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const linkToken = (html: string, page: "reset" | "verify") => {
  const m = new RegExp(`/account/${page}\\?token=([A-Za-z0-9._-]+)`).exec(html);
  if (!m) throw new Error(`no ${page} link in the email`);
  return m[1];
};

const reload = (tenantId: string, email: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(customers).where(eq(customers.email, email)))[0]);

beforeEach(() => {
  mockState.headers.clear();
  mockState.cookies.clear();
  mockState.deferred.length = 0;
  mockState.outbox.length = 0;
  mockState.mailDown = false;
});

describe("recovering an account alone", () => {
  it("a customer who forgot their password gets a link, sets a new one and signs in with it", async () => {
    const tenantId = await seedShop("rec-1");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });

    const asked = await customerRequestPasswordResetAction(undefined, form({ email: "ahmed@x.com" }));
    expect(asked.error).toBeUndefined();
    expect(asked.message).toMatch(/if an account exists/i);
    await afterResponse();
    expect(mockState.outbox).toHaveLength(1);

    const token = linkToken(mockState.outbox[0].html, "reset");
    const reset = await customerResetPasswordAction(undefined, form({ token, password: "new-secret-2" }));
    expect(reset).toEqual({ done: true });

    expect((await customerLoginAction(undefined, form({ email: "ahmed@x.com", password: "old-secret-1" }))).error).toBeTruthy();
    expect((await customerLoginAction(undefined, form({ email: "ahmed@x.com", password: "new-secret-2" }))).error).toBeUndefined();
    expect(mockState.cookies.has(CUSTOMER_COOKIE)).toBe(true);
  });

  it("answers a reset request identically whether or not the address has an account, before doing any of the work", async () => {
    const tenantId = await seedShop("rec-2");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });

    const known = await customerRequestPasswordResetAction(undefined, form({ email: "ahmed@x.com" }));
    // Nothing account-dependent has happened yet: the response is already decided.
    expect(await withTenant(tenantId, (tx) => tx.select().from(customerTokens))).toHaveLength(0);
    const unknown = await customerRequestPasswordResetAction(undefined, form({ email: "ghost@x.com" }));
    expect(unknown).toEqual(known);

    await afterResponse();
    expect(mockState.outbox.map((m) => m.to)).toEqual(["ahmed@x.com"]);
  });

  it("gives the same answer when the mail provider is down", async () => {
    const tenantId = await seedShop("rec-3");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    mockState.mailDown = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked = await customerRequestPasswordResetAction(undefined, form({ email: "ahmed@x.com" }));
    await expect(afterResponse()).resolves.toBeUndefined();
    expect(asked.message).toMatch(/if an account exists/i);
    logged.mockRestore();
  });

  it("asks for an email before pretending to send anything", async () => {
    await seedShop("rec-4");
    const res = await customerRequestPasswordResetAction(undefined, form({ email: "  " }));
    expect(res.error).toMatch(/email/i);
    expect(mockState.deferred).toHaveLength(0);
  });

  it("refuses a bad link and a short password with a message the customer can act on", async () => {
    const tenantId = await seedShop("rec-5");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    await customerRequestPasswordResetAction(undefined, form({ email: "ahmed@x.com" }));
    await afterResponse();
    const token = linkToken(mockState.outbox[0].html, "reset");

    expect((await customerResetPasswordAction(undefined, form({ token: "nonsense", password: "new-secret-2" }))).error)
      .toMatch(/no longer valid/i);
    expect((await customerResetPasswordAction(undefined, form({ token, password: "short" }))).error)
      .toMatch(/at least 8/i);
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "old-secret-1")).resolves.toBeDefined();
  });

  it("sends the reset email in Arabic to a customer reading the store in Arabic", async () => {
    const tenantId = await seedShop("rec-6", "ar");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const asked = await customerRequestPasswordResetAction(undefined, form({ email: "ahmed@x.com" }));
    await afterResponse();
    expect(asked.message).toMatch(/[؀-ۿ]/);
    expect(mockState.outbox[0].subject).toMatch(/[؀-ۿ]/);
    expect(mockState.outbox[0].html).toContain('dir="rtl"');
  });
});

describe("confirming an email address", () => {
  it("registration sends a confirmation link after the response; following it confirms the address", async () => {
    const tenantId = await seedShop("rec-10");
    const reg = await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123" }));
    expect(reg.error).toBeUndefined();
    expect(mockState.outbox).toHaveLength(0); // not sent on the request path
    await afterResponse();
    expect(mockState.outbox.map((m) => m.to)).toEqual(["sara@x.com"]);
    expect((await reload(tenantId, "sara@x.com")).emailVerifiedAt).toBeNull();

    const done = await customerVerifyEmailAction(undefined, form({ token: linkToken(mockState.outbox[0].html, "verify") }));
    expect(done).toEqual({ done: true });
    expect((await reload(tenantId, "sara@x.com")).emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("registration succeeds, signed in, even when the confirmation email cannot be sent", async () => {
    await seedShop("rec-11");
    mockState.mailDown = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const reg = await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123" }));
    await expect(afterResponse()).resolves.toBeUndefined();
    expect(reg.error).toBeUndefined();
    expect(mockState.cookies.has(CUSTOMER_COOKIE)).toBe(true);
    logged.mockRestore();
  });

  it("a signed-in customer can ask for the link again; a visitor cannot", async () => {
    await seedShop("rec-12");
    expect((await customerResendVerificationAction()).error).toMatch(/sign in/i);

    await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123" }));
    await afterResponse();
    const again = await customerResendVerificationAction();
    expect(again.error).toBeUndefined();
    expect(again.message).toMatch(/sent/i);
    expect(mockState.outbox).toHaveLength(2);
  });

  it("tells the customer when a confirmation link is no longer valid", async () => {
    await seedShop("rec-13");
    expect((await customerVerifyEmailAction(undefined, form({ token: "nonsense" }))).error).toMatch(/no longer valid/i);
  });
});

describe("confirming a phone number", () => {
  const codeIn = (html: string) => />(\d{6})</.exec(html)![1];

  /** Signs Sara up and has her confirm her email from the link, leaving an empty outbox. */
  async function saraWithConfirmedEmail() {
    await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123", phone: "01012345678" }));
    await afterResponse();
    await customerVerifyEmailAction(undefined, form({ token: linkToken(mockState.outbox[0].html, "verify") }));
    mockState.outbox.length = 0;
  }

  it("asks for the email to be confirmed first, and sends no code until it is", async () => {
    await seedShop("rec-19");
    await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123", phone: "01012345678" }));
    await afterResponse();
    mockState.outbox.length = 0;
    const started = await customerStartPhoneVerificationAction();
    expect(started.error).toMatch(/confirm your email/i);
    expect(mockState.outbox).toHaveLength(0);
  });

  it("a signed-in customer asks for a code and confirms their number with it", async () => {
    const tenantId = await seedShop("rec-20");
    await saraWithConfirmedEmail();

    const started = await customerStartPhoneVerificationAction();
    expect(started.error).toBeUndefined();
    expect(started.message).toContain("s•••@x.com");
    expect(mockState.outbox).toHaveLength(1);

    const code = codeIn(mockState.outbox[0].html);
    expect((await customerConfirmPhoneAction(undefined, form({ code: code === "000000" ? "000001" : "000000" }))).error)
      .toMatch(/isn't right/i);
    expect(await customerConfirmPhoneAction(undefined, form({ code }))).toEqual({ done: true });
    // An emailed code: the holder's confirmation, not proof of the handset.
    const sara = await reload(tenantId, "sara@x.com");
    expect(sara.phoneConfirmedAt).toBeInstanceOf(Date);
    expect(sara.phoneVerifiedAt).toBeNull();
  });

  it("changing the number in the profile un-confirms it", async () => {
    const tenantId = await seedShop("rec-21");
    await saraWithConfirmedEmail();
    await customerStartPhoneVerificationAction();
    await customerConfirmPhoneAction(undefined, form({ code: codeIn(mockState.outbox[0].html) }));

    const saved = await customerUpdateProfileAction(undefined, form({ name: "Sara", phone: "01199999999" }));
    expect(saved.saved).toBe(true);
    expect((await reload(tenantId, "sara@x.com")).phoneConfirmedAt).toBeNull();
  });

  it("is not available to a visitor who is not signed in", async () => {
    await seedShop("rec-22");
    expect((await customerStartPhoneVerificationAction()).error).toMatch(/sign in/i);
    expect((await customerConfirmPhoneAction(undefined, form({ code: "123456" }))).error).toMatch(/sign in/i);
  });
});

describe("limits a visitor runs into", () => {
  it("sign-up from one client address stops after a few accounts, with a message that says to wait", async () => {
    await seedShop("rec-30");
    for (let i = 0; i < REGISTRATION_PER_IP_HOURLY; i++) {
      mockState.cookies.clear();
      expect((await customerRegisterAction(undefined, form({ name: `C${i}`, email: `c${i}@x.com`, password: "secret-123" }))).error).toBeUndefined();
    }
    const refused = await customerRegisterAction(undefined, form({ name: "One more", email: "more@x.com", password: "secret-123" }));
    expect(refused.error).toMatch(/too many requests/i);
  });

  it("sign-in pauses after too many wrong passwords and says so, the same for any address", async () => {
    const tenantId = await seedShop("rec-31");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
    for (const email of ["ahmed@x.com", "ghost@x.com"]) {
      for (let i = 0; i < LOGIN_FAILURES_PER_ACCOUNT; i++) {
        mockState.headers.set("x-forwarded-for", `10.0.${email.length}.${i}`);
        await customerLoginAction(undefined, form({ email, password: "wrong-password" }));
      }
      const paused = await customerLoginAction(undefined, form({ email, password: "secret-123" }));
      expect(paused.error, email).toMatch(/too many sign-in attempts/i);
    }
    expect(mockState.cookies.has(CUSTOMER_COOKIE)).toBe(false);
  });

  it("stamps what the customer did with their client address and browser", async () => {
    const tenantId = await seedShop("rec-32");
    mockState.headers.set("user-agent", "Phone Browser");
    await customerRegisterAction(undefined, form({ name: "Sara", email: "sara@x.com", password: "secret-123" }));
    await afterResponse();
    const trail = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    const mine = trail.filter((a) => a.action === "customer.registered" || a.action === "customer.email_verification_sent");
    expect(mine).toHaveLength(2);
    for (const event of mine) expect(event.fingerprint).toMatchObject({ ip: "203.0.113.9", userAgent: "Phone Browser" });
  });
});
