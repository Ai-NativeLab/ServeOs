import { describe, it, expect, vi, afterEach } from "vitest";
import { placeOrder } from "@/server/ordering/service";
import { setOrderProtection } from "./settings";
import { OrderNotAcceptedError, OrderProtectionConfigError, CheckoutSessionExpiredError, OrderRetryLaterError } from "./errors";
import { MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN, botCheckState } from "./enforce";
import { blockPhone } from "./blocklist";
import { seedProtectionStore } from "./test-helpers";
import type { StorefrontContext } from "./enforce";

const ctx = (over: Partial<StorefrontContext> = {}): StorefrontContext => ({
  sessionId: "sess-bot-aaaaaaaaaaaa", tokenIssuedAt: Date.now() - 60_000, honeypot: null, phoneCode: null, resendPhoneCode: false, ip: "10.2.2.2", ...over,
});

describe("bot check at checkout", () => {
  it("is off by default: a filled honeypot, no token and an instant submit are all placed as before", async () => {
    const { t, order } = await seedProtectionStore("bot-off");
    await expect(placeOrder(t.id, order({ storefront: ctx({ honeypot: "x", sessionId: null, tokenIssuedAt: null }) }))).resolves.toMatchObject({ orderNumber: 1 });
  });

  it("when on, does not place an order with a filled honeypot: the shopper is asked to try again in a moment, kept as bot_suspected (review fix)", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-honey");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    const err = await placeOrder(t.id, order({ storefront: ctx({ honeypot: "http://spam" }) })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderRetryLaterError);
    expect(err.missedReason).toBe("bot_suspected");
    expect(err.code).toBe("order_retry_later");
    expect(err.messageFor("en")).toMatch(/moment/);
    expect(err.messageFor("en")).not.toMatch(/bot|automat|block/i);
  });

  it("when on, refuses a submission without a valid checkout token", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-token");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    await expect(placeOrder(t.id, order({ storefront: ctx({ sessionId: null, tokenIssuedAt: null }) }))).rejects.toBeInstanceOf(OrderNotAcceptedError);
  });

  it("when on, refuses a submit sooner than the minimum time after the page was served", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-fast");
    await setOrderProtection(t.id, { botCheck: true, minSecondsOnPage: 5 }, audit);
    // Too fast: not lost — the shopper is asked to try again in a moment (review fix).
    await expect(placeOrder(t.id, order({ storefront: ctx({ tokenIssuedAt: Date.now() - 2_000 }) }))).rejects.toBeInstanceOf(OrderRetryLaterError);
    await expect(placeOrder(t.id, order({ storefront: ctx({ tokenIssuedAt: Date.now() - 6_000 }) }))).resolves.toMatchObject({ orderNumber: 1 });
  });

  it("runs before the blocklist, so a bot never learns whether a number is blocked", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-first");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    await blockPhone(t.id, { phone: "01012345678" }, audit);
    const err = await placeOrder(t.id, order({ storefront: ctx({ honeypot: "x" }) })).catch((e) => e);
    expect(err.missedReason).toBe("bot_suspected");
  });

  it("never applies to WhatsApp, POS or staff orders (no storefront context)", async () => {
    const { t, order, audit, staff } = await seedProtectionStore("bot-channels");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    await expect(placeOrder(t.id, order({ channel: "whatsapp", customerPhone: "+201012345678", audit: { fingerprint: audit.fingerprint, actorType: "customer" } }))).resolves.toBeTruthy();
    await expect(placeOrder(t.id, order({ channel: "pos", cashierUserId: staff.id, audit }))).resolves.toBeTruthy();
    await expect(placeOrder(t.id, order({ audit }))).resolves.toBeTruthy();
  });

  it("validates the minimum time", async () => {
    const { t, audit } = await seedProtectionStore("bot-range");
    await expect(setOrderProtection(t.id, { minSecondsOnPage: 1 }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
    await expect(setOrderProtection(t.id, { minSecondsOnPage: 121 }, audit)).rejects.toBeInstanceOf(OrderProtectionConfigError);
  });

  it("one checkout token is good for at most eight order submissions; then the page must start a new session (review fix)", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-overuse");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    const junk = { lines: [{ productId: "00000000-0000-4000-8000-0000000000ff", quantity: 1, selectedOptionIds: [] }] };
    const tk = ctx({ tokenId: "tok-overuse-aaaaaaaa" });
    for (let i = 0; i < MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN; i++) {
      await expect(placeOrder(t.id, order({ ...junk, storefront: tk }))).rejects.toMatchObject({ code: "order_validation" });
    }
    await expect(placeOrder(t.id, order({ storefront: tk }))).rejects.toBeInstanceOf(CheckoutSessionExpiredError);
    // A refreshed token of the same session has its own allowance.
    await expect(placeOrder(t.id, order({ storefront: ctx({ tokenId: "tok-overuse-bbbbbbbb" }) }))).resolves.toMatchObject({ orderNumber: 1 });
  });

  it("with every protection off, a token is never counted", async () => {
    const { t, order } = await seedProtectionStore("bot-overuse-off");
    const tk = ctx({ tokenId: "tok-off-aaaaaaaaaaaa" });
    for (let i = 0; i < MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN + 2; i++) {
      await expect(placeOrder(t.id, order({ storefront: tk }))).resolves.toBeTruthy();
    }
  });
});

describe("the bot check's state on the settings page (review fix)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("says when the bot check runs without a checkout token secret", async () => {
    const { t, audit } = await seedProtectionStore("bot-state");
    expect(await botCheckState(t.id)).toBe("off");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    vi.stubEnv("CHECKOUT_TOKEN_SECRET", "");
    vi.stubEnv("SUPABASE_JWT_SECRET", "");
    // Development: tokens are signed with a key anyone can read in the source.
    expect(await botCheckState(t.id)).toBe("no_token_secret");
    // Production with no secret: no token is signed, only the hidden field runs.
    vi.stubEnv("NODE_ENV", "production");
    expect(await botCheckState(t.id)).toBe("no_token_secret");
    vi.stubEnv("CHECKOUT_TOKEN_SECRET", "a-real-secret-for-this-deployment");
    expect(await botCheckState(t.id)).toBe("active");
  });
});

