import { describe, it, expect, vi } from "vitest";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { FakeEmailProvider } from "@/server/email";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import { auditLogs } from "@/server/platform/audit.schema";
import { customers, customerTokens, customerRateEvents } from "./schema";
import {
  registerCustomer, authenticateCustomer, CustomerAuthError,
  createCustomerSession, validateCustomerSession,
} from "./service";
import { requestPasswordReset, resetPasswordWithToken } from "./password-reset";
import { PASSWORD_RESET_TTL_MS, RESET_PER_CUSTOMER_HOURLY, RESET_PER_IP_HOURLY } from "./limits";

async function seedShop(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant" }).returning();
  return t.id;
}

/** The reset link's token, read out of the email the customer would receive. */
export function tokenIn(html: string): string {
  const m = /\/account\/reset\?token=([A-Za-z0-9._-]+)/.exec(html);
  if (!m) throw new Error("no reset link in the email");
  return m[1];
}

describe("password reset by email", () => {
  it("mails the customer a link that sets a new password", async () => {
    const tenantId = await seedShop("pr-1");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();

    await requestPasswordReset(tenantId, "Ahmed@X.com", { ip: "1.1.1.1", locale: "en", provider: mail });

    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("ahmed@x.com");
    expect(mail.sent[0].html).toContain("http://pr-1.serveos.localhost:3000/account/reset?token=");

    const result = await resetPasswordWithToken(tenantId, tokenIn(mail.sent[0].html), "new-secret-2");
    expect(result).toEqual({ ok: true });

    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "old-secret-1")).rejects.toThrow(CustomerAuthError);
    const me = await authenticateCustomer(tenantId, "ahmed@x.com", "new-secret-2");
    expect(me.email).toBe("ahmed@x.com");
  });

  /** A shop with one registered customer who has just asked for a reset link. */
  async function askedForReset(slug: string, at?: Date) {
    const tenantId = await seedShop(slug);
    const customer = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail, now: at });
    return { tenantId, customer, mail, token: tokenIn(mail.sent[0].html) };
  }

  it("a link works once", async () => {
    const { tenantId, token } = await askedForReset("pr-2");
    expect(await resetPasswordWithToken(tenantId, token, "new-secret-2")).toEqual({ ok: true });
    expect(await resetPasswordWithToken(tenantId, token, "third-secret-3")).toEqual({ ok: false, code: "invalid_token" });
    // The second attempt changed nothing.
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "new-secret-2")).resolves.toBeDefined();
  });

  it("a link stops working when it expires", async () => {
    const longAgo = new Date(Date.now() - PASSWORD_RESET_TTL_MS - 1000);
    const { tenantId, token } = await askedForReset("pr-3", longAgo);
    expect(await resetPasswordWithToken(tenantId, token, "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "old-secret-1")).resolves.toBeDefined();
  });

  it("signs the customer out everywhere when the password is reset", async () => {
    const { tenantId, customer, token } = await askedForReset("pr-4");
    const phone = await createCustomerSession(tenantId, customer.id, "phone");
    const laptop = await createCustomerSession(tenantId, customer.id, "laptop");
    await resetPasswordWithToken(tenantId, token, "new-secret-2");
    expect(await validateCustomerSession(tenantId, phone)).toBeNull();
    expect(await validateCustomerSession(tenantId, laptop)).toBeNull();
  });

  it("refuses a link that was tampered with, or presented at another shop", async () => {
    const { tenantId, token } = await askedForReset("pr-5");
    const other = await seedShop("pr-5b");
    const [id] = token.split(".");
    expect(await resetPasswordWithToken(tenantId, `${id}.not-the-secret`, "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
    expect(await resetPasswordWithToken(tenantId, "garbage", "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
    expect(await resetPasswordWithToken(other, token, "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "old-secret-1")).resolves.toBeDefined();
  });

  it("rejects a short password and leaves the link usable", async () => {
    const { tenantId, token } = await askedForReset("pr-6");
    expect(await resetPasswordWithToken(tenantId, token, "short")).toEqual({ ok: false, code: "weak_password" });
    expect(await resetPasswordWithToken(tenantId, token, "long-enough-1")).toEqual({ ok: true });
  });

  it("asking again retires the earlier link", async () => {
    const { tenantId, mail, token: first } = await askedForReset("pr-7");
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
    const second = tokenIn(mail.sent[1].html);
    expect(second).not.toBe(first);
    expect(await resetPasswordWithToken(tenantId, first, "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
    expect(await resetPasswordWithToken(tenantId, second, "new-secret-2")).toEqual({ ok: true });
  });

  it("keeps only a hash of the link's secret", async () => {
    const { tenantId, token } = await askedForReset("pr-8");
    const secret = token.split(".")[1];
    const rows = await withTenant(tenantId, (tx) => tx.select().from(customerTokens));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(JSON.stringify(audits)).not.toContain(secret);
  });

  it("counts a completed reset as proof of the mailbox", async () => {
    const { tenantId, customer, token } = await askedForReset("pr-9");
    expect(customer.emailVerifiedAt).toBeNull();
    await resetPasswordWithToken(tenantId, token, "new-secret-2");
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(customers).where(eq(customers.id, customer.id)));
    expect(row.emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("records the request and the reset in the audit trail, as the customer", async () => {
    const { tenantId, customer, token } = await askedForReset("pr-10");
    await resetPasswordWithToken(tenantId, token, "new-secret-2");
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
    const mine = audits.filter((a) => a.action.startsWith("customer.password_reset"));
    expect(mine.map((a) => a.action)).toEqual(["customer.password_reset_requested", "customer.password_reset"]);
    expect(mine.every((a) => a.actorType === "customer" && a.entityId === customer.id)).toBe(true);
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("answers the same, sends nothing and stores nothing for an address with no account", async () => {
    const tenantId = await seedShop("pr-11");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    const opts = { ip: "1.1.1.1", locale: "en" as const, provider: mail };

    const known = await requestPasswordReset(tenantId, "ahmed@x.com", opts);
    const unknown = await requestPasswordReset(tenantId, "ghost@x.com", opts);

    expect(unknown).toBe(known);
    expect(mail.sent.map((m) => m.to)).toEqual(["ahmed@x.com"]);
    expect(await withTenant(tenantId, (tx) => tx.select().from(customerTokens))).toHaveLength(1);
  });

  it("does not reach an account at a different shop with the same email", async () => {
    const roma = await seedShop("pr-12");
    const nobio = await seedShop("pr-12b");
    await registerCustomer(roma, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(nobio, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
    expect(mail.sent).toHaveLength(0);
  });

  it("sends nothing to a disabled account, and an earlier link stops working once it is disabled", async () => {
    const { tenantId, customer, mail, token } = await askedForReset("pr-13");
    await withTenant(tenantId, (tx) => tx.update(customers).set({ status: "disabled" }).where(eq(customers.id, customer.id)));

    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
    expect(mail.sent).toHaveLength(1); // only the one from before it was disabled

    expect(await resetPasswordWithToken(tenantId, token, "new-secret-2")).toEqual({ ok: false, code: "invalid_token" });
  });

  it("stops mailing one account after a few requests in an hour", async () => {
    const tenantId = await seedShop("pr-14");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    // Different addresses each time: this is the per-account limit, not the per-address one.
    for (let i = 0; i < RESET_PER_CUSTOMER_HOURLY + 2; i++) {
      await requestPasswordReset(tenantId, "ahmed@x.com", { ip: `10.0.0.${i}`, locale: "en", provider: mail });
    }
    expect(mail.sent).toHaveLength(RESET_PER_CUSTOMER_HOURLY);
  });

  it("lets the account ask again once the hour has passed", async () => {
    const tenantId = await seedShop("pr-15");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    for (let i = 0; i < RESET_PER_CUSTOMER_HOURLY; i++) {
      await requestPasswordReset(tenantId, "ahmed@x.com", { ip: null, locale: "en", provider: mail, now: twoHoursAgo });
    }
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: null, locale: "en", provider: mail });
    expect(mail.sent).toHaveLength(RESET_PER_CUSTOMER_HOURLY + 1);
  });

  it("stops one client address from causing reset mail to many accounts", async () => {
    const tenantId = await seedShop("pr-16");
    const mail = new FakeEmailProvider();
    const people = RESET_PER_IP_HOURLY + 2;
    for (let i = 0; i < people; i++) {
      await registerCustomer(tenantId, { name: `C${i}`, email: `c${i}@x.com`, password: "old-secret-1" });
    }
    for (let i = 0; i < people; i++) {
      await requestPasswordReset(tenantId, `c${i}@x.com`, { ip: "6.6.6.6", locale: "en", provider: mail });
    }
    expect(mail.sent).toHaveLength(RESET_PER_IP_HOURLY);
    // Another address is unaffected.
    await requestPasswordReset(tenantId, `c${people - 1}@x.com`, { ip: "7.7.7.7", locale: "en", provider: mail });
    expect(mail.sent).toHaveLength(RESET_PER_IP_HOURLY + 1);
  });

  it("limits requests that carry no client address per account, so one account cannot use up everyone's allowance", async () => {
    const tenantId = await seedShop("pr-17");
    const mail = new FakeEmailProvider();
    const people = RESET_PER_IP_HOURLY + 1;
    for (let i = 0; i < people; i++) {
      await registerCustomer(tenantId, { name: `C${i}`, email: `c${i}@x.com`, password: "old-secret-1" });
    }
    // One account is hammered with address-less requests…
    for (let i = 0; i < RESET_PER_CUSTOMER_HOURLY + 3; i++) {
      await requestPasswordReset(tenantId, "c0@x.com", { ip: null, locale: "en", provider: mail });
    }
    expect(mail.sent).toHaveLength(RESET_PER_CUSTOMER_HOURLY);
    // …and every other address-less customer can still get their link.
    for (let i = 1; i < people; i++) {
      await requestPasswordReset(tenantId, `c${i}@x.com`, { ip: null, locale: "en", provider: mail });
    }
    expect(mail.sent).toHaveLength(RESET_PER_CUSTOMER_HOURLY + people - 1);
  });

  it("writes the email in Arabic, right to left, for a customer reading the store in Arabic", async () => {
    const tenantId = await seedShop("pr-18");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: null, locale: "ar", provider: mail });
    const [message] = mail.sent;
    expect(message.subject).toBe("إعادة تعيين كلمة المرور لحسابك في Roma Pizza");
    expect(message.html).toContain('dir="rtl"');
    expect(message.html).toContain("خلال 60 دقيقة");
    expect(message.html).not.toMatch(/Reset your|Choose a new password/);
    expect(tokenIn(message.html)).toBeTruthy();
  });

  describe("when the email cannot be sent", () => {
    async function failingSecondRequest(slug: string) {
      const asked = await askedForReset(slug);
      asked.mail.failNext = new Error("Resend send failed: 500");
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const outcome = await requestPasswordReset(asked.tenantId, "ahmed@x.com", {
        ip: "1.1.1.1", userAgent: "vitest", locale: "en", provider: asked.mail,
      });
      const logLines = logged.mock.calls.map((c) => String(c[0]));
      logged.mockRestore();
      return { ...asked, outcome, logLines };
    }

    it("answers as usual, and the link the customer already has keeps working", async () => {
      const { tenantId, token, outcome } = await failingSecondRequest("pr-19");
      expect(outcome).toBeUndefined();
      // The failed request left no link of its own behind…
      expect(await withTenant(tenantId, (tx) => tx.select().from(customerTokens))).toHaveLength(1);
      // …and did not kill the earlier one.
      expect(await resetPasswordWithToken(tenantId, token, "new-secret-2")).toEqual({ ok: true });
    });

    it("still counts the attempt, so a failing provider is not an unlimited retry", async () => {
      const { tenantId, mail } = await failingSecondRequest("pr-20");
      for (let i = 0; i < 5; i++) {
        await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
      }
      // One before the failure, the failure itself, then only what is left of the hour's allowance.
      expect(mail.sent).toHaveLength(RESET_PER_CUSTOMER_HOURLY - 1);
      const counted = await withTenant(tenantId, (tx) => tx.select().from(customerRateEvents).where(eq(customerRateEvents.kind, "password_reset")));
      expect(counted).toHaveLength(RESET_PER_CUSTOMER_HOURLY);
    });

    it("records the failure in the store's audit trail and raises one platform alert, without the address", async () => {
      const { tenantId, customer, mail, logLines } = await failingSecondRequest("pr-21");
      mail.failNext = new Error("Resend send failed: 500");
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "1.1.1.1", locale: "en", provider: mail });
      quiet.mockRestore();

      const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
      const failures = audits.filter((a) => a.action === "customer.message_send_failed");
      expect(failures).toHaveLength(2);
      expect(failures[0]).toMatchObject({
        entityId: customer.id, actorType: "system",
        metadata: { what: "password_reset_email", channel: "email", cause: "Resend send failed: 500" },
      });
      // Two failures, one cause, one alert.
      const alerts = await db.select().from(auditLogs);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ action: "alert.customer_message_send_failed", target: "email: Resend send failed: 500", tenantId });
      expect(JSON.stringify([failures, alerts, logLines])).not.toContain("ahmed@x.com");
      expect((await verifyChain(tenantId)).ok).toBe(true);
    });
  });

  it("stamps the customer's own events with the client address and user agent, as staff events are", async () => {
    const tenantId = await seedShop("pr-22");
    await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "old-secret-1" });
    const mail = new FakeEmailProvider();
    await requestPasswordReset(tenantId, "ahmed@x.com", { ip: "203.0.113.9", userAgent: "Phone Browser", locale: "en", provider: mail });
    await resetPasswordWithToken(tenantId, tokenIn(mail.sent[0].html), "new-secret-2", { ip: "203.0.113.9", userAgent: "Phone Browser" });
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    const mine = audits.filter((a) => a.action.startsWith("customer.password_reset"));
    expect(mine).toHaveLength(2);
    for (const event of mine) expect(event.fingerprint).toMatchObject({ ip: "203.0.113.9", userAgent: "Phone Browser" });
  });
});
