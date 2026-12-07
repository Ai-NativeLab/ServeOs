import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

const { CHECKOUT_COOKIE_VALUE, jar } = vi.hoisted(() => {
  const value = "test-browser-cookie-aaaaaaaaaaaaaaaa";
  return { CHECKOUT_COOKIE_VALUE: value, jar: { checkout: value as string | undefined } };
});

/** Order protection (G6, #236) at the storefront's order route. */

const placeOrderMock = vi.fn(
  async (_tenantId: string, _input: Record<string, unknown>): Promise<{ orderId: string; orderNumber: number; statusToken: string }> => ({
    orderId: "o-1", orderNumber: 1, statusToken: "tok",
  }),
);
vi.mock("@/server/ordering/service", () => ({
  placeOrder: (...args: [string, Record<string, unknown>]) => placeOrderMock(...args),
}));
vi.mock("@/server/tenancy", () => ({
  getTenantBySlug: vi.fn(async () => ({ id: "t-1", slug: "roma", status: "active", country: "EG" })),
  isTenantServable: vi.fn(() => true),
}));
vi.mock("@/server/customers/require-customer", () => ({ CUSTOMER_COOKIE: "cust" }));
vi.mock("@/server/customers/service", () => ({ validateCustomerSession: vi.fn(async () => null) }));
vi.mock("@/server/checkout-config", async () => {
  const { resolveCheckoutFields } = await import("@/lib/checkout-fields");
  return { getCheckoutFieldsForCountry: vi.fn(async (_t: string, country: string) => resolveCheckoutFields([], country)) };
});
const captureMock = vi.fn(async (_t: string, _i: Record<string, unknown>) => ({ status: "captured", id: "m-1" }));
vi.mock("@/server/missed-orders", () => ({
  captureMissedOrder: (t: string, i: Record<string, unknown>) => captureMock(t, i),
  missedOrderOnPlaced: () => async () => {},
}));
// The browser's checkout cookie (G6 review fix: the checkout token is bound to it).
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "serveos_checkout" && jar.checkout ? { value: jar.checkout } : undefined) }),
}));

import { POST } from "./route";
import { issueCheckoutToken } from "@/server/missed-orders/checkout-token";
import { OrderNotAcceptedError, OrderRetryLaterError, PhoneOrderLimitError, PhoneConfirmationRequiredError } from "@/server/risk/errors";

const req = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost/api/orders", {
    method: "POST",
    body: JSON.stringify({ slug: "roma", branchId: "b-1", fulfillmentType: "pickup",
      customerName: "C", customerPhone: "01012345678", lines: [{ productId: "p-1", quantity: 1, selectedOptionIds: [] }], ...body }),
    headers: { "content-type": "application/json" },
  });

describe("/api/orders order protection (G6)", () => {
  it("a blocked number gets the neutral refusal in the shopper's language — never a success — and is kept as blocked_phone", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderNotAcceptedError("blocked_phone"); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE), locale: "ar" }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("order_not_accepted");
    expect(body.error).toBe("تعذّر تنفيذ هذا الطلب. يرجى التواصل مع المتجر.");
    expect(body.statusToken).toBeUndefined();
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "blocked_phone", reasonDetail: "order_not_accepted" });
  });

  it("an automated submission gets the same neutral refusal, kept as bot_suspected only when it carries this store's token", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderNotAcceptedError("bot_suspected"); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE), trap: "x" }));
    expect(await res.json()).toMatchObject({ code: "order_not_accepted", error: "We could not place this order. Please contact the store." });
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "bot_suspected" });
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderNotAcceptedError("bot_suspected"); });
    captureMock.mockClear();
    await POST(req({ trap: "x" }));
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("a per-phone limit refusal is kept as phone_limit", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new PhoneOrderLimitError(2); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE) }));
    expect((await res.json()).code).toBe("phone_order_limit");
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "phone_limit" });
  });

  it("asking for a phone code is not a refusal: nothing is kept, and the masked destination is returned", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new PhoneConfirmationRequiredError("•••• 5678"); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE) }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "phone_confirmation_required", sentTo: "•••• 5678" });
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("hands placeOrder the storefront context the protection rules need, from the token — never the body", async () => {
    const checkoutToken = issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE)!;
    await POST(req({ checkoutToken, trap: "http://spam", phoneCode: " 123456 ", resendPhoneCode: true, sessionId: "chosen" }));
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as { storefront?: Record<string, unknown> };
    expect(sent.storefront).toMatchObject({ honeypot: "http://spam", phoneCode: "123456", resendPhoneCode: true });
    expect(sent.storefront?.sessionId).toBe(checkoutToken.split(".")[0]);
    expect(typeof sent.storefront?.tokenIssuedAt).toBe("number");
  });

  it("a checkout token replayed from another client carries no session there (G6 review fix)", async () => {
    const checkoutToken = issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE)!;
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderNotAcceptedError("bot_suspected"); });
    captureMock.mockClear();
    jar.checkout = "a-different-browser-cookie-bbbbbbbbbbb";
    try {
      await POST(req({ checkoutToken }));
      jar.checkout = undefined;
      await POST(req({ checkoutToken }));
    } finally {
      jar.checkout = CHECKOUT_COOKIE_VALUE;
    }
    for (const call of placeOrderMock.mock.calls.slice(-2)) {
      expect((call[1] as { storefront?: Record<string, unknown> }).storefront).toMatchObject({ sessionId: null, tokenId: null, tokenIssuedAt: null });
    }
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("hands placeOrder the token's own id and the session's start, for the use cap and the time floor", async () => {
    const checkoutToken = issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE)!;
    await POST(req({ checkoutToken }));
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as { storefront?: Record<string, unknown> };
    const [, tokenId, startedAt] = checkoutToken.split(".");
    expect(sent.storefront).toMatchObject({ tokenId, tokenIssuedAt: Number(startedAt) });
  });

  it("a submit the time floor or the hidden field stopped asks the shopper to try again in a moment, and is kept as bot_suspected (review fix)", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderRetryLaterError(); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE), trap: "x", whatsappConsent: true }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "order_retry_later", error: "Please wait a moment, then place your order again." });
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "bot_suspected", reasonDetail: "order_retry_later" });
  });

  it("reads the hidden field under its new name, not one autofill fills (review fix)", async () => {
    await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE), trap: "filled", website: "https://shop.example" }));
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as { storefront?: Record<string, unknown> };
    expect(sent.storefront?.honeypot).toBe("filled");
    await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE), website: "https://shop.example" }));
    expect(((placeOrderMock.mock.lastCall?.[1] ?? {}) as { storefront?: Record<string, unknown> }).storefront?.honeypot).toBeNull();
  });
});
