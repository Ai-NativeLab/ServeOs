import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

/** #49: the order route's online-payment half, with the services mocked. */

const placeOrderMock = vi.fn(async (_t: string, _i: Record<string, unknown>) => ({ orderId: "o-1", orderNumber: 7, statusToken: "tok", total: 120, itemIds: [] }));
vi.mock("@/server/ordering/service", () => ({ placeOrder: (...a: [string, Record<string, unknown>]) => placeOrderMock(...a) }));

const startMock = vi.fn(async (_t: string, _i: Record<string, unknown>): Promise<{ checkoutUrl: string; attemptId: string }> => ({ checkoutUrl: "https://eg.checkout.paymob.com/?publicKey=pk&clientSecret=cs", attemptId: "a-1" }));
vi.mock("@/server/payments/gateway/checkout", async (orig) => ({
  ...(await orig<typeof import("@/server/payments/gateway/checkout")>()),
  startOrderPayment: (...a: [string, Record<string, unknown>]) => startMock(...a),
}));

vi.mock("@/server/tenancy", () => ({
  getTenantBySlug: vi.fn(async () => ({ id: "t-1", slug: "roma", status: "active", country: "EG" })),
  isTenantServable: vi.fn(() => true),
}));
vi.mock("@/server/customers/require-customer", () => ({ CUSTOMER_COOKIE: "cust" }));
vi.mock("@/server/customers/service", () => ({ validateCustomerSession: vi.fn(async () => null) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

import { POST } from "./route";
import { GatewayPaymentStartError } from "@/server/payments/gateway/errors";

const req = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost/api/orders", {
    method: "POST",
    body: JSON.stringify({ slug: "roma", branchId: "b-1", fulfillmentType: "pickup", customerName: "C", customerPhone: "01012345678",
      lines: [{ productId: "p-1", quantity: 1, selectedOptionIds: [] }], ...body }),
    headers: { "content-type": "application/json" },
  });

beforeEach(() => { placeOrderMock.mockClear(); startMock.mockClear(); });

describe("/api/orders — online payment (#49)", () => {
  it("refuses card/wallet without a valid payer email BEFORE any order exists", async () => {
    for (const payerEmail of [undefined, "", "nope"]) {
      const res = await POST(req({ paymentMethod: "card", payerEmail, locale: "ar" }));
      expect(res.status).toBe(422);
      expect((await res.json()).code).toBe("payer_email_required");
    }
    expect(placeOrderMock).not.toHaveBeenCalled();
  });

  it("places the order, then starts payment for THAT order and returns the checkout URL", async () => {
    const res = await POST(req({ paymentMethod: "wallet", payerEmail: " a@example.com ", total: 1, amount: 1 }));
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data).toMatchObject({ statusToken: "tok", payment: { checkoutUrl: "https://eg.checkout.paymob.com/?publicKey=pk&clientSecret=cs" } });
    expect(placeOrderMock.mock.lastCall?.[1].paymentMethod).toBe("wallet");
    const [, startInput] = startMock.mock.lastCall!;
    // No amount travels from the request: only the order id the server created.
    expect(startInput).toMatchObject({ orderId: "o-1", payerEmail: "a@example.com" });
    expect(Object.keys(startInput)).not.toContain("amount");
  });

  it("still answers 201 with the order when the payment could not start, so the shopper can retry from the order page", async () => {
    startMock.mockRejectedValueOnce(new GatewayPaymentStartError("unknown", "timeout"));
    const res = await POST(req({ paymentMethod: "card", payerEmail: "a@example.com" }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ statusToken: "tok", payment: { error: "payment_start_failed" } });
  });

  it("never starts a payment for cash or offline orders", async () => {
    await POST(req({ paymentMethod: "cash", payerEmail: "a@example.com" }));
    await POST(req({}));
    expect(startMock).not.toHaveBeenCalled();
  });
});
