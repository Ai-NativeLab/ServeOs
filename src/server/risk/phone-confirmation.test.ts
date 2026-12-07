import { describe, it, expect, vi, afterEach } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder, type PlaceOrderInput } from "@/server/ordering/service";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import { customerRateEvents } from "@/server/customers/schema";
import { hashTarget } from "@/server/customers/rate-limits";
import type { OtpMessage, OtpProvider } from "@/server/auth/otp";
import { checkoutPhoneCodes } from "./schema";
import { setOrderProtection } from "./settings";
import {
  checkoutCodeSender, phoneConfirmationState, purgeCheckoutPhoneCodes, CONFIRMATION_VALID_MS,
} from "./phone-confirmation";
import {
  PhoneConfirmationRequiredError, PhoneCodeInvalidError, PhoneCodeLockedError, PhoneCodeRateLimitedError,
  CheckoutSessionExpiredError, PhoneCodeSendFailedError, OrderNotAcceptedError, PhoneOrderLimitError,
} from "./errors";
import { blockPhone } from "./blocklist";
import { seedProtectionStore } from "./test-helpers";
import type { StorefrontContext } from "./enforce";

class FakeWhatsApp implements OtpProvider {
  readonly channel = "whatsapp" as const;
  sent: OtpMessage[] = [];
  async send(m: OtpMessage) { this.sent.push(m); }
}

const ctx = (over: Partial<StorefrontContext> = {}): StorefrontContext => ({
  sessionId: "sess-aaaaaaaaaaaaaaaa", tokenIssuedAt: Date.now() - 60_000, honeypot: null, phoneCode: null, resendPhoneCode: false, ip: "10.1.1.1", ...over,
});

async function confirmingStore(slug: string) {
  const s = await seedProtectionStore(slug);
  await setOrderProtection(s.t.id, { phoneConfirmation: true }, s.audit);
  const fake = new FakeWhatsApp();
  vi.spyOn(checkoutCodeSender, "resolve").mockResolvedValue(fake);
  const web = (over: Partial<StorefrontContext> = {}, input: Partial<PlaceOrderInput> = {}) =>
    placeOrder(s.t.id, s.order({ storefront: ctx(over), locale: "ar", ...input }));
  return { ...s, fake, web };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("checkout_phone_codes", () => {
  it("is tenant-isolated (FORCE RLS)", async () => {
    const a = await seedProtectionStore("pc-rls-a");
    const b = await seedProtectionStore("pc-rls-b");
    await withTenant(a.t.id, (tx) => tx.insert(checkoutPhoneCodes).values({ tenantId: a.t.id, sessionId: "s", phoneKey: "1", codeHash: "h", expiresAt: new Date() }));
    expect(await withTenant(b.t.id, (tx) => tx.select().from(checkoutPhoneCodes))).toHaveLength(0);
    expect(await db.select().from(checkoutPhoneCodes)).toHaveLength(0);
    await expect(withTenant(b.t.id, (tx) => tx.insert(checkoutPhoneCodes).values({ tenantId: a.t.id, sessionId: "s", phoneKey: "1", codeHash: "h", expiresAt: new Date() }))).rejects.toThrow();
  });
});

describe("the code sender", () => {
  it("is WhatsApp only — none without OTP_CHANNEL=whatsapp and an active linked number; never email", async () => {
    const { t } = await seedProtectionStore("pc-sender");
    expect(await checkoutCodeSender.resolve(t.id)).toBeNull();
    vi.stubEnv("OTP_CHANNEL", "whatsapp");
    expect(await checkoutCodeSender.resolve(t.id)).toBeNull();
    await db.insert(whatsappAccounts).values({ tenantId: t.id, wabaId: "w", phoneNumberId: "pn-pc-sender", displayPhoneNumber: "+20100", tokenRef: "x" });
    expect((await checkoutCodeSender.resolve(t.id))?.channel).toBe("whatsapp");
  });

  it("the settings state says the switch waits on WhatsApp connect when there is no sender", async () => {
    const { t, audit } = await seedProtectionStore("pc-state");
    expect(await phoneConfirmationState(t.id)).toBe("off");
    await setOrderProtection(t.id, { phoneConfirmation: true }, audit);
    expect(await phoneConfirmationState(t.id)).toBe("waiting_on_whatsapp");
    vi.spyOn(checkoutCodeSender, "resolve").mockResolvedValue(new FakeWhatsApp());
    expect(await phoneConfirmationState(t.id)).toBe("active");
  });

  it("while it waits on WhatsApp connect, orders are accepted without a code (fail-open, stated)", async () => {
    const { t, audit, order } = await seedProtectionStore("pc-waiting");
    await setOrderProtection(t.id, { phoneConfirmation: true }, audit);
    await expect(placeOrder(t.id, order({ storefront: ctx() }))).resolves.toMatchObject({ orderNumber: 1 });
  });
});

describe("placeOrder with phone confirmation on", () => {
  it("sends a WhatsApp code and does not place the order until it is confirmed", async () => {
    const { t, fake, web } = await confirmingStore("pc-flow");
    const err = await web().catch((e) => e);
    expect(err).toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(err.sentTo).toBe("•••• 5678");
    expect(err.missedReason).toBeNull();
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ to: "201012345678", locale: "ar", storeName: "Store" });
    const rows = await withTenant(t.id, (tx) => tx.select().from(checkoutPhoneCodes));
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).not.toContain(fake.sent[0].code);

    await expect(web({ phoneCode: "000000" === fake.sent[0].code ? "111111" : "000000" })).rejects.toBeInstanceOf(PhoneCodeInvalidError);
    await expect(web({ phoneCode: fake.sent[0].code })).resolves.toMatchObject({ orderNumber: 1 });
    // Confirmed for this session and phone: a second order needs no new code.
    await expect(web()).resolves.toMatchObject({ orderNumber: 2 });
    expect(fake.sent).toHaveLength(1);
  });

  it("a submit without a code while one is live does not send another; resend does", async () => {
    const { fake, web } = await confirmingStore("pc-resend");
    await web().catch(() => {});
    await expect(web()).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(1);
    // One code per minute per session: an immediate resend is not sent either.
    await expect(web({ resendPhoneCode: true })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(1);
  });

  it("locks the code after five wrong guesses: the shopper failed, kept as phone_unconfirmed", async () => {
    const { fake, web } = await confirmingStore("pc-lock");
    await web().catch(() => {});
    const wrong = fake.sent[0].code === "999999" ? "888888" : "999999";
    for (let i = 0; i < 4; i++) await expect(web({ phoneCode: wrong })).rejects.toBeInstanceOf(PhoneCodeInvalidError);
    const locked = await web({ phoneCode: wrong }).catch((e) => e);
    expect(locked).toBeInstanceOf(PhoneCodeLockedError);
    expect(locked.missedReason).toBe("phone_unconfirmed");
    await expect(web({ phoneCode: fake.sent[0].code })).rejects.toBeInstanceOf(PhoneCodeLockedError);
  });

  it("an expired code is refused as locked", async () => {
    const { t, fake, web } = await confirmingStore("pc-expired");
    await web().catch(() => {});
    await withTenant(t.id, (tx) => tx.update(checkoutPhoneCodes).set({ expiresAt: sql`now() - interval '1 minute'` }));
    await expect(web({ phoneCode: fake.sent[0].code })).rejects.toBeInstanceOf(PhoneCodeLockedError);
  });

  it("a confirmation does not carry to another session or another phone, and lapses after 30 minutes", async () => {
    const { t, fake, web } = await confirmingStore("pc-scope");
    await web().catch(() => {});
    await web({ phoneCode: fake.sent[0].code });
    await expect(web({ sessionId: "sess-bbbbbbbbbbbbbbbb" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    await expect(web({}, { customerPhone: "01112345678" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    await withTenant(t.id, (tx) => tx.update(checkoutPhoneCodes)
      .set({ confirmedAt: new Date(Date.now() - CONFIRMATION_VALID_MS - 1000) }).where(eq(checkoutPhoneCodes.sessionId, "sess-aaaaaaaaaaaaaaaa")));
    await expect(web()).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
  });

  it("needs a checkout session to bind the code to", async () => {
    const { web } = await confirmingStore("pc-nosession");
    await expect(web({ sessionId: null, tokenIssuedAt: null })).rejects.toBeInstanceOf(CheckoutSessionExpiredError);
  });

  it("limits codes per number: the sixth in an hour is refused and kept as phone_unconfirmed", async () => {
    const { fake, web } = await confirmingStore("pc-rate");
    // Each session from its own address: one address may start only two of a
    // number's sessions an hour (review fix), which is tested on its own.
    for (let i = 0; i < 5; i++) {
      await expect(web({ sessionId: `sess-rate-${i}-aaaaaaaaaa`, ip: `10.5.0.${i}` })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    }
    const err = await web({ sessionId: "sess-rate-6-aaaaaaaaaa", ip: "10.5.0.6" }).catch((e) => e);
    expect(err).toBeInstanceOf(PhoneCodeRateLimitedError);
    expect(err.missedReason).toBe("phone_unconfirmed");
    expect(fake.sent).toHaveLength(5);
  });

  it("a failed send is refused and kept as phone_unconfirmed", async () => {
    const { web } = await confirmingStore("pc-sendfail");
    vi.spyOn(checkoutCodeSender, "resolve").mockResolvedValue({ channel: "whatsapp", send: async () => { throw new Error("meta down"); } });
    await expect(web()).rejects.toBeInstanceOf(PhoneCodeSendFailedError);
  });

  it("never asks a WhatsApp-bot order, a POS sale or a staff order for a code", async () => {
    const { t, order, audit, staff, fake } = await confirmingStore("pc-channels");
    await expect(placeOrder(t.id, order({ channel: "whatsapp", customerPhone: "+201012345678", audit: { fingerprint: audit.fingerprint, actorType: "customer" } }))).resolves.toBeTruthy();
    await expect(placeOrder(t.id, order({ channel: "pos", cashierUserId: staff.id, audit }))).resolves.toBeTruthy();
    await expect(placeOrder(t.id, order({ audit }))).resolves.toBeTruthy();
    expect(fake.sent).toHaveLength(0);
  });

  it("codes older than a day are purged", async () => {
    const { t, web } = await confirmingStore("pc-purge");
    await web().catch(() => {});
    expect(await purgeCheckoutPhoneCodes(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000))).toBe(1);
    expect(await withTenant(t.id, (tx) => tx.select().from(checkoutPhoneCodes))).toHaveLength(0);
  });
});

describe("a code is sent only for an order that would otherwise be placed (review fix)", () => {
  it("an invalid cart never triggers a send", async () => {
    const { fake, web } = await confirmingStore("pc-v-cart");
    const junk = await web({}, { lines: [{ productId: "00000000-0000-4000-8000-0000000000ff", quantity: 1, selectedOptionIds: [] }] }).catch((e) => e);
    expect(junk).not.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(junk.code).toBe("order_validation");
    await expect(web({}, { lines: [] })).rejects.not.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(0);
  });

  it("an unknown branch, an undeliverable area or a missed minimum never triggers a send", async () => {
    const { fake, web } = await confirmingStore("pc-v-area");
    await expect(web({}, { branchId: "00000000-0000-4000-8000-0000000000fe" })).rejects.not.toBeInstanceOf(PhoneConfirmationRequiredError);
    await expect(web({}, { fulfillmentType: "delivery", areaId: "00000000-0000-4000-8000-0000000000fd", addressText: "x" })).rejects.not.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(0);
  });

  it("a blocked number never gets a code: it gets the neutral refusal", async () => {
    const { t, audit, fake, web } = await confirmingStore("pc-v-block");
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    await expect(web()).rejects.toBeInstanceOf(OrderNotAcceptedError);
    expect(fake.sent).toHaveLength(0);
  });

  it("a number over the daily limit never gets a code", async () => {
    const { t, audit, fake, web, order } = await confirmingStore("pc-v-limit");
    await setOrderProtection(t.id, { maxOrdersPerPhonePerDay: 1 }, audit);
    await placeOrder(t.id, order({ channel: "whatsapp", customerPhone: "+201012345678", audit: { fingerprint: audit.fingerprint, actorType: "customer" } }));
    await expect(web()).rejects.toBeInstanceOf(PhoneOrderLimitError);
    expect(fake.sent).toHaveLength(0);
  });
});

describe("a failed send (review fix)", () => {
  it("leaves no code behind, so the next submit sends one instead of claiming one was sent", async () => {
    const { t, fake, web } = await confirmingStore("pc-failed-row");
    vi.spyOn(checkoutCodeSender, "resolve").mockResolvedValueOnce({ channel: "whatsapp", send: async () => { throw new Error("meta down"); } });
    await expect(web()).rejects.toBeInstanceOf(PhoneCodeSendFailedError);
    expect(await withTenant(t.id, (tx) => tx.select().from(checkoutPhoneCodes))).toHaveLength(0);
    await expect(web()).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(1);
  });
});

/** Lets the one-minute resend pause pass for every code of this store. */
const pauseOver = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.update(checkoutPhoneCodes).set({ createdAt: sql`now() - interval '2 minutes'` }));

describe("sends are bounded per checkout token and per checkout session (review fix)", () => {
  it("one checkout token causes at most three sends", async () => {
    const { t, fake, web } = await confirmingStore("pc-token-cap");
    const tk = { tokenId: "tok-aaaaaaaaaaaaaaaa" };
    await expect(web(tk)).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    for (let i = 0; i < 2; i++) {
      await pauseOver(t.id);
      await expect(web({ ...tk, resendPhoneCode: true })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    }
    expect(fake.sent).toHaveLength(3);
    await pauseOver(t.id);
    await expect(web({ ...tk, resendPhoneCode: true })).rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
    expect(fake.sent).toHaveLength(3);
  });

  it("one checkout session causes at most five sends, whatever its tokens and numbers", async () => {
    const { t, fake, web } = await confirmingStore("pc-session-cap");
    const phones = ["01012345678", "01112345678", "01212345678"];
    let n = 0;
    for (const [i, phone] of phones.entries()) {
      for (let j = 0; j < 2 && n < 5; j++, n++) {
        await pauseOver(t.id);
        await expect(web({ tokenId: `tok-${i}-aaaaaaaaaaaa`, resendPhoneCode: j > 0 }, { customerPhone: phone }))
          .rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
      }
    }
    expect(fake.sent).toHaveLength(5);
    await pauseOver(t.id);
    await expect(web({ tokenId: "tok-9-aaaaaaaaaaaa", resendPhoneCode: true }, { customerPhone: "01212345678" }))
      .rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
    expect(fake.sent).toHaveLength(5);
  });
});

describe("nobody can lock a shopper out of phone codes (review fix)", () => {
  it("repeat sends within one session count once toward the number's hourly allowance", async () => {
    const { t, fake, web } = await confirmingStore("pc-distinct");
    await expect(web({ ip: "10.9.0.1" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    for (let i = 0; i < 2; i++) {
      await pauseOver(t.id);
      await expect(web({ ip: "10.9.0.1", resendPhoneCode: true })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    }
    // Four more sessions, each a first send: five distinct sessions in all.
    for (let i = 2; i <= 5; i++) {
      await expect(web({ sessionId: `sess-distinct-${i}-aaaaaaaa`, ip: `10.9.0.${i}` })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    }
    expect(fake.sent).toHaveLength(7);
    await expect(web({ sessionId: "sess-distinct-6-aaaaaaaa", ip: "10.9.0.6" })).rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
  });

  it("one address cannot use up a number's allowance: the shopper on their own phone still gets a code", async () => {
    const { fake, web } = await confirmingStore("pc-pair");
    for (let i = 1; i <= 2; i++) {
      await expect(web({ sessionId: `sess-attacker-${i}-aaaaaaa`, ip: "10.66.0.1" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    }
    await expect(web({ sessionId: "sess-attacker-3-aaaaaaa", ip: "10.66.0.1" })).rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
    await expect(web({ sessionId: "sess-victim-aaaaaaaaaaa", ip: "10.1.2.3" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(3);
  });

  it("past the store-wide allowance, a first code for a new shopper is still sent; repeats wait", async () => {
    const { t, fake, web } = await confirmingStore("pc-store-cap");
    await expect(web({ sessionId: "sess-repeat-aaaaaaaaaaa", ip: "10.3.3.3" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    // An attacker has used the whole hourly allowance from one address.
    const flood = Array.from({ length: 500 }, () => ({
      tenantId: t.id, kind: "checkout_phone_code_store", ip: "10.66.6.6", targetHash: hashTarget("checkout-phone-code:store"), createdAt: new Date(),
    }));
    await withTenant(t.id, (tx) => tx.insert(customerRateEvents).values(flood));
    await pauseOver(t.id);
    await expect(web({ sessionId: "sess-repeat-aaaaaaaaaaa", ip: "10.3.3.3", resendPhoneCode: true })).rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
    await expect(web({ sessionId: "sess-attack-new-aaaaaaa", ip: "10.66.6.6" }, { customerPhone: "01112345678" })).rejects.toBeInstanceOf(PhoneCodeRateLimitedError);
    await expect(web({ sessionId: "sess-newcomer-aaaaaaaaa", ip: "10.4.4.4" }, { customerPhone: "01212345678" })).rejects.toBeInstanceOf(PhoneConfirmationRequiredError);
    expect(fake.sent).toHaveLength(2);
  });
});
