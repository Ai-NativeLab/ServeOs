import { describe, it, expect } from "vitest";
import { placeOrder } from "@/server/ordering/service";
import { setOrderProtection } from "./settings";
import { OrderNotAcceptedError, OrderProtectionConfigError } from "./errors";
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

  it("when on, refuses a filled honeypot with the same neutral refusal as a block, kept as bot_suspected", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-honey");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    const err = await placeOrder(t.id, order({ storefront: ctx({ honeypot: "http://spam" }) })).catch((e) => e);
    expect(err).toBeInstanceOf(OrderNotAcceptedError);
    expect(err.missedReason).toBe("bot_suspected");
    expect(err.code).toBe("order_not_accepted");
  });

  it("when on, refuses a submission without a valid checkout token", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-token");
    await setOrderProtection(t.id, { botCheck: true }, audit);
    await expect(placeOrder(t.id, order({ storefront: ctx({ sessionId: null, tokenIssuedAt: null }) }))).rejects.toBeInstanceOf(OrderNotAcceptedError);
  });

  it("when on, refuses a submit sooner than the minimum time after the page was served", async () => {
    const { t, order, audit } = await seedProtectionStore("bot-fast");
    await setOrderProtection(t.id, { botCheck: true, minSecondsOnPage: 5 }, audit);
    await expect(placeOrder(t.id, order({ storefront: ctx({ tokenIssuedAt: Date.now() - 2_000 }) }))).rejects.toBeInstanceOf(OrderNotAcceptedError);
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
});
