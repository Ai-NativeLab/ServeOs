import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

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
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { POST } from "./route";
import { issueCheckoutToken } from "@/server/missed-orders/checkout-token";
import { OrderNotAcceptedError, PhoneOrderLimitError, PhoneConfirmationRequiredError } from "@/server/risk/errors";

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
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1"), locale: "ar" }));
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
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1"), website: "x" }));
    expect(await res.json()).toMatchObject({ code: "order_not_accepted", error: "We could not place this order. Please contact the store." });
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "bot_suspected" });
    placeOrderMock.mockImplementationOnce(async () => { throw new OrderNotAcceptedError("bot_suspected"); });
    captureMock.mockClear();
    await POST(req({ website: "x" }));
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("a per-phone limit refusal is kept as phone_limit", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new PhoneOrderLimitError(2); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1") }));
    expect((await res.json()).code).toBe("phone_order_limit");
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "phone_limit" });
  });

  it("asking for a phone code is not a refusal: nothing is kept, and the masked destination is returned", async () => {
    placeOrderMock.mockImplementationOnce(async () => { throw new PhoneConfirmationRequiredError("•••• 5678"); });
    captureMock.mockClear();
    const res = await POST(req({ checkoutToken: issueCheckoutToken("t-1") }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "phone_confirmation_required", sentTo: "•••• 5678" });
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("hands placeOrder the storefront context the protection rules need, from the token — never the body", async () => {
    const checkoutToken = issueCheckoutToken("t-1")!;
    await POST(req({ checkoutToken, website: "http://spam", phoneCode: " 123456 ", resendPhoneCode: true, sessionId: "chosen" }));
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as { storefront?: Record<string, unknown> };
    expect(sent.storefront).toMatchObject({ honeypot: "http://spam", phoneCode: "123456", resendPhoneCode: true });
    expect(sent.storefront?.sessionId).toBe(checkoutToken.split(".")[0]);
    expect(typeof sent.storefront?.tokenIssuedAt).toBe("number");
  });
});
