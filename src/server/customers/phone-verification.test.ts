import { describe, it, expect, vi, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import { FakeEmailProvider } from "@/server/email";
import { EmailOtpProvider, WhatsAppOtpProvider, OTP_MAX_ATTEMPTS, OTP_TTL_MS } from "@/server/auth/otp";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import { customers, customerOtpCodes } from "./schema";
import { registerCustomer } from "./service";
import { startPhoneVerification, confirmPhoneVerification, resolveOtpProvider, hasLivePhoneCode } from "./phone-verification";
import { OTP_PER_CUSTOMER_HOURLY, OTP_RESEND_COOLDOWN_MS } from "./limits";

async function seedShop(slug: string, country = "EG") {
  const [t] = await db.insert(tenants).values({ slug, name: "Roma Pizza", country, vertical: "restaurant" }).returning();
  return t.id;
}

/** A shop, a customer with a phone number, and an inbox that catches their codes. */
async function withPhone(slug: string, phone: string | null = "01012345678") {
  const tenantId = await seedShop(slug);
  const customer = await registerCustomer(tenantId, { name: "Ahmed", email: "ahmed@x.com", password: "secret-123", phone: phone ?? undefined });
  const mail = new FakeEmailProvider();
  return { tenantId, customer, mail, provider: new EmailOtpProvider(mail) };
}

const codeIn = (html: string) => {
  const m = />(\d{6})</.exec(html);
  if (!m) throw new Error("no code in the email");
  return m[1];
};
const wrong = (code: string) => (code === "000000" ? "000001" : "000000");

const reload = (tenantId: string, id: string) =>
  withTenant(tenantId, async (tx) => (await tx.select().from(customers).where(eq(customers.id, id)))[0]);

describe("phone verification by one-time code", () => {
  it("sends a code and marks the number verified when the customer enters it", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-1");

    const started = await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    expect(started).toEqual({ ok: true, channel: "email", sentTo: "a•••@x.com" });
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("ahmed@x.com");

    expect(await confirmPhoneVerification(tenantId, customer.id, codeIn(mail.sent[0].html))).toEqual({ ok: true });
    const after = await reload(tenantId, customer.id);
    expect(after.phoneVerifiedAt).toBeInstanceOf(Date);
    expect(after.phoneVerifiedVia).toBe("email");
  });

  it("refuses a wrong code but still accepts the right one afterwards", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-2");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);
    expect(await confirmPhoneVerification(tenantId, customer.id, wrong(code))).toEqual({ ok: false, code: "invalid_code" });
    expect((await reload(tenantId, customer.id)).phoneVerifiedAt).toBeNull();
    expect(await confirmPhoneVerification(tenantId, customer.id, code)).toEqual({ ok: true });
  });

  it("locks a code after too many wrong guesses, even against the right one", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-3");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++) {
      expect(await confirmPhoneVerification(tenantId, customer.id, wrong(code))).toEqual({ ok: false, code: "invalid_code" });
    }
    expect(await confirmPhoneVerification(tenantId, customer.id, code)).toEqual({ ok: false, code: "too_many_attempts" });
    expect((await reload(tenantId, customer.id)).phoneVerifiedAt).toBeNull();
  });

  it("stops accepting a code when it expires", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-4");
    const issuedAt = new Date(Date.now() - OTP_TTL_MS - 1000);
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider, now: issuedAt });
    expect(await confirmPhoneVerification(tenantId, customer.id, codeIn(mail.sent[0].html))).toEqual({ ok: false, code: "no_code" });
  });

  it("accepts a code once", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-5");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);
    await confirmPhoneVerification(tenantId, customer.id, code);
    expect(await confirmPhoneVerification(tenantId, customer.id, code)).toEqual({ ok: false, code: "no_code" });
  });

  it("keeps only a hash of the code, and never writes the code to the audit trail", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-6");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);
    await confirmPhoneVerification(tenantId, customer.id, wrong(code));
    await confirmPhoneVerification(tenantId, customer.id, code);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(customerOtpCodes));
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).not.toContain(code);
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(JSON.stringify(audits)).not.toContain(code);
  });

  it("records each step in the audit trail, as the customer", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-7");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);
    await confirmPhoneVerification(tenantId, customer.id, wrong(code));
    await confirmPhoneVerification(tenantId, customer.id, code);
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(auditEvents.seq));
    const mine = audits.filter((a) => a.action.startsWith("customer.phone_"));
    expect(mine.map((a) => a.action)).toEqual([
      "customer.phone_verification_sent", "customer.phone_verification_failed", "customer.phone_verified",
    ]);
    expect(mine.every((a) => a.actorType === "customer" && a.entityId === customer.id)).toBe(true);
    expect(mine[2].metadata).toMatchObject({ channel: "email" });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("makes the customer wait before asking for another code, then replaces the old one", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-8");
    const t0 = new Date(Date.now() - 5 * 60_000);
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider, now: t0 });
    const tooSoon = new Date(t0.getTime() + OTP_RESEND_COOLDOWN_MS - 1000);
    expect(await startPhoneVerification(tenantId, customer.id, { locale: "en", provider, now: tooSoon }))
      .toEqual({ ok: false, code: "cooldown" });
    expect(mail.sent).toHaveLength(1);

    const later = new Date(t0.getTime() + OTP_RESEND_COOLDOWN_MS + 1000);
    expect((await startPhoneVerification(tenantId, customer.id, { locale: "en", provider, now: later })).ok).toBe(true);
    const [first, second] = mail.sent.map((m) => codeIn(m.html));
    if (first !== second) {
      expect(await confirmPhoneVerification(tenantId, customer.id, first)).toEqual({ ok: false, code: "invalid_code" });
    }
    expect(await confirmPhoneVerification(tenantId, customer.id, second)).toEqual({ ok: true });
  });

  it("limits how many codes one account can be sent in an hour", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-9");
    const start = Date.now() - 50 * 60_000;
    const results = [];
    for (let i = 0; i < OTP_PER_CUSTOMER_HOURLY + 1; i++) {
      const now = new Date(start + i * (OTP_RESEND_COOLDOWN_MS + 1000));
      results.push(await startPhoneVerification(tenantId, customer.id, { locale: "en", provider, now }));
    }
    expect(results.at(-1)).toEqual({ ok: false, code: "rate_limited" });
    expect(mail.sent).toHaveLength(OTP_PER_CUSTOMER_HOURLY);
  });

  it("has nothing to verify without a phone number, or once the number is verified", async () => {
    const none = await withPhone("pv-10", null);
    expect(await startPhoneVerification(none.tenantId, none.customer.id, { locale: "en", provider: none.provider }))
      .toEqual({ ok: false, code: "no_phone" });

    const { tenantId, customer, mail, provider } = await withPhone("pv-10b");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    await confirmPhoneVerification(tenantId, customer.id, codeIn(mail.sent[0].html));
    expect(await startPhoneVerification(tenantId, customer.id, { locale: "en", provider }))
      .toEqual({ ok: false, code: "already_verified" });
    expect(mail.sent).toHaveLength(1);
  });

  it("does not let a code confirm a number the customer switched to after it was sent", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-11");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    await withTenant(tenantId, (tx) => tx.update(customers).set({ phone: "01199999999" }).where(eq(customers.id, customer.id)));
    expect(await confirmPhoneVerification(tenantId, customer.id, codeIn(mail.sent[0].html))).toEqual({ ok: false, code: "no_code" });
    expect((await reload(tenantId, customer.id)).phoneVerifiedAt).toBeNull();
  });

  it("does not verify a new number when the profile is switching numbers at the same moment the old number's code is confirmed", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-11b");
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    const code = codeIn(mail.sent[0].html);

    // A profile save that has changed the number but not committed yet…
    let confirming: Promise<unknown> = Promise.resolve();
    await withTenant(tenantId, async (tx) => {
      await tx.select().from(customers).where(eq(customers.id, customer.id)).for("update");
      await tx.update(customers).set({ phone: "01199999999" }).where(eq(customers.id, customer.id));
      // …while the code for the OLD number is being confirmed.
      confirming = confirmPhoneVerification(tenantId, customer.id, code);
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(await confirming).toEqual({ ok: false, code: "no_code" });
    const after = await reload(tenantId, customer.id);
    expect(after.phone).toBe("01199999999");
    expect(after.phoneVerifiedAt).toBeNull();
  });

  it("does not accept one customer's code for another", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-12");
    const sara = await registerCustomer(tenantId, { name: "Sara", email: "sara@x.com", password: "secret-123", phone: "01112345678" });
    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    expect(await confirmPhoneVerification(tenantId, sara.id, codeIn(mail.sent[0].html))).toEqual({ ok: false, code: "no_code" });
  });

  it("reports a failed send and does not count it against the customer", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-13");
    mail.failNext = new Error("provider down");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await startPhoneVerification(tenantId, customer.id, { locale: "en", provider }))
      .toEqual({ ok: false, code: "send_failed" });
    expect(await withTenant(tenantId, (tx) => tx.select().from(customerOtpCodes))).toHaveLength(0);
    logged.mockRestore();
    // No cooldown is owed for a code that never left.
    expect((await startPhoneVerification(tenantId, customer.id, { locale: "en", provider })).ok).toBe(true);
  });
});

describe("whether a code is waiting to be entered", () => {
  it("is true from the moment a code is sent until it is used, expires, or the number changes", async () => {
    const { tenantId, customer, mail, provider } = await withPhone("pv-30");
    expect(await hasLivePhoneCode(tenantId, customer.id)).toBe(false);

    await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    expect(await hasLivePhoneCode(tenantId, customer.id)).toBe(true);
    expect(await hasLivePhoneCode(tenantId, customer.id, new Date(Date.now() + OTP_TTL_MS + 1000))).toBe(false);

    await withTenant(tenantId, (tx) => tx.update(customers).set({ phone: "01199999999" }).where(eq(customers.id, customer.id)));
    expect(await hasLivePhoneCode(tenantId, customer.id)).toBe(false);
    await withTenant(tenantId, (tx) => tx.update(customers).set({ phone: "01012345678" }).where(eq(customers.id, customer.id)));

    await confirmPhoneVerification(tenantId, customer.id, codeIn(mail.sent[0].html));
    expect(await hasLivePhoneCode(tenantId, customer.id)).toBe(false);
  });
});

describe("phone verification over WhatsApp", () => {
  const linkWhatsapp = async (tenantId: string) =>
    (await db.insert(whatsappAccounts).values({
      tenantId, wabaId: "w", phoneNumberId: `pn-${tenantId}`, displayPhoneNumber: "+20100", tokenRef: "env://X", status: "active",
    }).returning())[0];

  it("messages the code to the number itself, in international form, and records the channel", async () => {
    const { tenantId, customer } = await withPhone("pv-20", "010 1234 5678");
    const whatsapp = new FakeWhatsAppProvider();
    const provider = new WhatsAppOtpProvider(whatsapp, await linkWhatsapp(tenantId));

    const started = await startPhoneVerification(tenantId, customer.id, { locale: "en", provider });
    expect(started).toEqual({ ok: true, channel: "whatsapp", sentTo: "•••• 5678" });
    expect(whatsapp.sent).toHaveLength(1);
    expect(whatsapp.sent[0].waId).toBe("201012345678");

    const text = whatsapp.sent[0].msg;
    const code = /\b(\d{6})\b/.exec(text.kind === "text" ? text.body : "")![1];
    expect(await confirmPhoneVerification(tenantId, customer.id, code)).toEqual({ ok: true });
    expect((await reload(tenantId, customer.id)).phoneVerifiedVia).toBe("whatsapp");
  });

  describe("channel selection", () => {
    afterEach(() => { delete process.env.OTP_CHANNEL; });

    it("is email by default, even for a store with a linked WhatsApp number", async () => {
      const tenantId = await seedShop("pv-21");
      await linkWhatsapp(tenantId);
      expect((await resolveOtpProvider(tenantId)).channel).toBe("email");
    });

    it("is WhatsApp only when switched on AND the store has an active linked number", async () => {
      process.env.OTP_CHANNEL = "whatsapp";
      const linked = await seedShop("pv-22");
      await linkWhatsapp(linked);
      const unlinked = await seedShop("pv-22b");
      expect((await resolveOtpProvider(linked)).channel).toBe("whatsapp");
      expect((await resolveOtpProvider(unlinked)).channel).toBe("email");
    });
  });
});
