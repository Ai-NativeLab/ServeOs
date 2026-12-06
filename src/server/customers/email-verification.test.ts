import { describe, it, expect, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import { FakeEmailProvider } from "@/server/email";
import { auditLogs } from "@/server/platform/audit.schema";
import { customers, customerTokens } from "./schema";
import { registerCustomer, authenticateCustomer } from "./service";
import { sendEmailVerification, verifyEmailWithToken } from "./email-verification";
import { resetPasswordWithToken } from "./password-reset";
import { EMAIL_VERIFICATION_TTL_MS, VERIFICATION_PER_CUSTOMER_HOURLY, VERIFICATION_PER_IP_HOURLY } from "./limits";

async function seedShop(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country: "EG", vertical: "restaurant" }).returning();
  return t.id;
}

function tokenIn(html: string): string {
  const m = /\/account\/verify\?token=([A-Za-z0-9._-]+)/.exec(html);
  if (!m) throw new Error("no verification link in the email");
  return m[1];
}

async function registered(slug: string) {
  const tenantId = await seedShop(slug);
  const customer = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123" });
  return { tenantId, customer, mail: new FakeEmailProvider() };
}

const reload = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(customers).where(eq(customers.id, id)))[0]);

describe("email verification", () => {
  it("mails a link that marks the address as verified", async () => {
    const { tenantId, customer, mail } = await registered("ev-1");
    expect(customer.emailVerifiedAt).toBeNull();

    const sent = await sendEmailVerification(tenantId, customer.id, { ip: "1.1.1.1", locale: "en", provider: mail });
    expect(sent).toEqual({ ok: true });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("ahmed@x.com");
    expect(mail.sent[0].subject).toBe("Confirm your email for Roma Pizza");
    expect(mail.sent[0].html).toContain("http://ev-1.serveos.localhost:3000/account/verify?token=");

    expect(await verifyEmailWithToken(tenantId, tokenIn(mail.sent[0].html))).toEqual({ ok: true });
    expect((await reload(tenantId, customer.id)).emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("the account works before it is verified", async () => {
    const { tenantId } = await registered("ev-2");
    const me = await authenticateCustomer(tenantId, "ahmed@x.com", "secret-123");
    expect(me.emailVerifiedAt).toBeNull();
  });

  it("a link works once, and not after it expires", async () => {
    const { tenantId, customer, mail } = await registered("ev-3");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    const token = tokenIn(mail.sent[0].html);
    expect(await verifyEmailWithToken(tenantId, token)).toEqual({ ok: true });
    expect(await verifyEmailWithToken(tenantId, token)).toEqual({ ok: false, code: "invalid_token" });

    const other = await registerCustomer(tenantId, { name: "Sara", email: "sara@x.com", password: "secret-123" });
    const longAgo = new Date(Date.now() - EMAIL_VERIFICATION_TTL_MS - 1000);
    await sendEmailVerification(tenantId, other.id, { ip: null, locale: "en", provider: mail, now: longAgo });
    expect(await verifyEmailWithToken(tenantId, tokenIn(mail.sent[1].html))).toEqual({ ok: false, code: "invalid_token" });
    expect((await reload(tenantId, other.id)).emailVerifiedAt).toBeNull();
  });

  it("a verification link cannot be used to reset the password", async () => {
    const { tenantId, customer, mail } = await registered("ev-4");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    const result = await resetPasswordWithToken(tenantId, tokenIn(mail.sent[0].html), "attacker-pass-1");
    expect(result).toEqual({ ok: false, code: "invalid_token" });
    await expect(authenticateCustomer(tenantId, "ahmed@x.com", "secret-123")).resolves.toBeDefined();
  });

  it("sends nothing once the address is verified", async () => {
    const { tenantId, customer, mail } = await registered("ev-5");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    await verifyEmailWithToken(tenantId, tokenIn(mail.sent[0].html));
    expect(await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail }))
      .toEqual({ ok: false, code: "already_verified" });
    expect(mail.sent).toHaveLength(1);
  });

  it("limits how many verification emails one account can be sent in an hour", async () => {
    const { tenantId, customer, mail } = await registered("ev-6");
    const results = [];
    for (let i = 0; i < VERIFICATION_PER_CUSTOMER_HOURLY + 1; i++) {
      results.push(await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail }));
    }
    expect(results.at(-1)).toEqual({ ok: false, code: "rate_limited" });
    expect(mail.sent).toHaveLength(VERIFICATION_PER_CUSTOMER_HOURLY);
  });

  it("only the newest link works", async () => {
    const { tenantId, customer, mail } = await registered("ev-7");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    expect(await verifyEmailWithToken(tenantId, tokenIn(mail.sent[0].html))).toEqual({ ok: false, code: "invalid_token" });
    expect(await verifyEmailWithToken(tenantId, tokenIn(mail.sent[1].html))).toEqual({ ok: true });
  });

  it("writes the email in Arabic for a customer reading the store in Arabic", async () => {
    const { tenantId, customer, mail } = await registered("ev-8");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "ar", provider: mail });
    expect(mail.sent[0].subject).toBe("تأكيد بريدك الإلكتروني في Roma Pizza");
    expect(mail.sent[0].html).toContain('dir="rtl"');
    expect(mail.sent[0].html).toContain("خلال 24 ساعة");
  });

  it("when a resend fails: says so, keeps the earlier link working, counts the attempt, and reports it", async () => {
    const { tenantId, customer, mail } = await registered("ev-9");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    const earlier = tokenIn(mail.sent[0].html);

    mail.failNext = new Error("Resend send failed: 503");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail }))
      .toEqual({ ok: false, code: "send_failed" });
    const logLines = logged.mock.calls.map((c) => String(c[0]));
    logged.mockRestore();

    // Only the link that was actually delivered exists, and it still works.
    expect(await withTenant(tenantId, (tx) => tx.select().from(customerTokens))).toHaveLength(1);
    // The failed attempt used up one of the hour's sends.
    const results = [];
    for (let i = 0; i < VERIFICATION_PER_CUSTOMER_HOURLY; i++) {
      results.push(await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail }));
    }
    expect(results.filter((r) => r.ok)).toHaveLength(VERIFICATION_PER_CUSTOMER_HOURLY - 2);

    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(audits.filter((a) => a.action === "customer.message_send_failed")).toHaveLength(1);
    const alerts = await db.select().from(auditLogs);
    expect(alerts.map((a) => a.target)).toEqual(["email: Resend send failed: 503"]);
    expect(JSON.stringify([alerts, logLines])).not.toContain("ahmed@x.com");
    expect(earlier).toBeTruthy();
  });

  it("the earlier link survives a failed resend", async () => {
    const { tenantId, customer, mail } = await registered("ev-9b");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    mail.failNext = new Error("provider down");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    logged.mockRestore();
    expect(await verifyEmailWithToken(tenantId, tokenIn(mail.sent[0].html))).toEqual({ ok: true });
  });

  it("limits how many verification emails one client address can cause across accounts", async () => {
    const tenantId = await seedShop("ev-9c");
    const mail = new FakeEmailProvider();
    const results = [];
    for (let i = 0; i < VERIFICATION_PER_IP_HOURLY + 2; i++) {
      const c = await registerCustomer(tenantId, { name: `C${i}`, email: `c${i}@x.com`, password: "secret-123" });
      results.push(await sendEmailVerification(tenantId, c.id, { ip: "6.6.6.6", locale: "en", provider: mail }));
    }
    expect(results.filter((r) => r.ok)).toHaveLength(VERIFICATION_PER_IP_HOURLY);
    expect(results.at(-1)).toEqual({ ok: false, code: "rate_limited" });
  });

  it("records the send and the verification in the audit trail without the link", async () => {
    const { tenantId, customer, mail } = await registered("ev-10");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    const token = tokenIn(mail.sent[0].html);
    await verifyEmailWithToken(tenantId, token);
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
    expect(audits.map((a) => a.action).filter((a) => a.startsWith("customer.email_")))
      .toEqual(["customer.email_verification_sent", "customer.email_verified"]);
    expect(JSON.stringify(audits)).not.toContain(token.split(".")[1]);
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("does not verify a customer of another shop", async () => {
    const { tenantId, customer, mail } = await registered("ev-11");
    const other = await seedShop("ev-11b");
    await sendEmailVerification(tenantId, customer.id, { ip: null, locale: "en", provider: mail });
    expect(await verifyEmailWithToken(other, tokenIn(mail.sent[0].html))).toEqual({ ok: false, code: "invalid_token" });
    expect(await sendEmailVerification(other, customer.id, { ip: null, locale: "en", provider: mail }))
      .toEqual({ ok: false, code: "not_found" });
  });
});
