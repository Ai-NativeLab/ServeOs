import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

const { CHECKOUT_COOKIE_VALUE, jar } = vi.hoisted(() => {
  const value = "test-browser-cookie-aaaaaaaaaaaaaaaa";
  return { CHECKOUT_COOKIE_VALUE: value, jar: { checkout: value as string | undefined } };
});

/**
 * Test-gap pins from the PR #187 review:
 *  1. `/api/orders` builds its input from an explicit allowlist — a client
 *     CANNOT smuggle `channel` (which would arm the walk-in sentinel or any
 *     other channel-specific behaviour).
 *  2. The POS walk-in sentinel `000000000` is refused on the web channel at
 *     the service layer, even if a client sends it.
 */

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

vi.mock("@/server/customers/require-customer", () => ({
  CUSTOMER_COOKIE: "cust",
}));

vi.mock("@/server/customers/service", () => ({
  validateCustomerSession: vi.fn(async () => null),
}));

// The store's checkout fields (G4, #226): defaults unless a test sets rows.
const fieldRows: { current: CheckoutFieldRow[] } = { current: [] };
vi.mock("@/server/checkout-config", async () => {
  const { resolveCheckoutFields } = await import("@/lib/checkout-fields");
  return { getCheckoutFieldsForCountry: vi.fn(async (_t: string, country: string) => resolveCheckoutFields(fieldRows.current, country)) };
});

// Missed orders (G5, #228): the captures this route makes.
const captureMock = vi.fn(async (_t: string, _i: Record<string, unknown>) => ({ status: "captured", id: "m-1" }));
const onPlacedMock = vi.fn((_t: string, _i: Record<string, unknown>) => async () => {});
vi.mock("@/server/missed-orders", () => ({
  captureMissedOrder: (t: string, i: Record<string, unknown>) => captureMock(t, i),
  missedOrderOnPlaced: (t: string, i: Record<string, unknown>) => onPlacedMock(t, i),
}));

// The browser's checkout cookie (G6 review fix: the checkout token is bound to it).
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "serveos_checkout" && jar.checkout ? { value: jar.checkout } : undefined) }),
}));

import { POST } from "./route";
import type { CheckoutFieldRow } from "@/lib/checkout-fields";
import { issueCheckoutToken, verifyCheckoutToken } from "@/server/missed-orders/checkout-token";


const req = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost/api/orders", {
    method: "POST",
    body: JSON.stringify({ slug: "roma", branchId: "b-1", fulfillmentType: "pickup",
      customerName: "C", customerPhone: "01012345678", lines: [{ productId: "p-1", quantity: 1, selectedOptionIds: [] }], ...body }),
    headers: { "content-type": "application/json" },
  });

describe("/api/orders channel hardening (#187 review)", () => {
  it("ignores a client-supplied channel — the route always places as web", async () => {
    await POST(req({ channel: "pos" }));
    // The allowlist means `channel` is ABSENT from the service input entirely.
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as Record<string, unknown>;
    expect(sent.channel).toBeUndefined();
  });

  it("passes the sentinel through untouched — enforcement lives in the SERVICE on web", async () => {
    const res = await POST(req({ customerPhone: "000000000", paymentMethod: "cash" }));
    expect(res.status).toBe(201);
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as Record<string, unknown>;
    expect(sent.customerPhone).toBe("000000000");
    expect(sent.channel).toBeUndefined();
  });
});

describe("/api/orders prescriptionId (#187 review)", () => {
  it("answers 400 for a prescriptionId that is not a UUID, before it reaches a uuid column", async () => {
    placeOrderMock.mockClear();
    const res = await POST(req({ prescriptionId: "not-a-uuid" }));
    expect(res.status).toBe(400);
    expect(placeOrderMock).not.toHaveBeenCalled();
  });

  it("forwards a well-formed prescriptionId", async () => {
    const id = "6f1c2e0a-3b4d-4c5e-8f90-123456789abc";
    await POST(req({ prescriptionId: id }));
    expect((placeOrderMock.mock.lastCall?.[1] ?? {}).prescriptionId).toBe(id);
  });
});

describe("/api/orders locale (R1)", () => {
  it("hands the shopper's language to placeOrder so the order records it", async () => {
    await POST(req({ locale: "ar" }));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).locale).toBe("ar");
    await POST(req({ locale: "en" }));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).locale).toBe("en");
  });

  it("records nothing for a missing or unsupported locale", async () => {
    await POST(req({}));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).locale).toBeUndefined();
    await POST(req({ locale: "fr" }));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).locale).toBeUndefined();
  });
});

describe("/api/orders refusals carry a code the storefront can translate", () => {
  it("names an unexpected failure server_error", async () => {
    placeOrderMock.mockRejectedValueOnce(new Error("boom"));
    const res = await POST(req({}));
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("server_error");
  });

  it("names a malformed body invalid_request", async () => {
    const res = await POST(new NextRequest("http://localhost/api/orders", { method: "POST", body: "{not json" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("invalid_request");
  });
});

describe("/api/orders offline payment fields (R4)", () => {
  it("places a bank transfer as bank, not as cash", async () => {
    await POST(req({ paymentMethod: "bank", paymentReference: "TRX-1" }));
    const sent = placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>;
    expect(sent.paymentMethod).toBe("bank");
  });

  it("still falls back to cash for a method that does not exist", async () => {
    await POST(req({ paymentMethod: "bitcoin" }));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).paymentMethod).toBe("cash");
  });

  it("hands the uploaded receipt's id to placeOrder, and never a URL", async () => {
    const id = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
    await POST(req({ paymentMethod: "instapay", paymentReference: "R", paymentProofId: id, paymentProofUrl: "https://x.test/r.jpg" }));
    const sent = placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>;
    expect(sent.paymentProofId).toBe(id);
    // The old free-text URL field is gone: a client cannot point an order at an address of its choosing.
    expect(sent).not.toHaveProperty("paymentProofUrl");
  });

  it("drops a receipt id that is not a UUID rather than passing it on", async () => {
    await POST(req({ paymentMethod: "instapay", paymentReference: "R", paymentProofId: "nope" }));
    expect((placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).paymentProofId).toBeUndefined();
  });
});

describe("/api/orders checkout fields (G4, #226)", () => {
  const phone2 = (over: Partial<CheckoutFieldRow> = {}): CheckoutFieldRow => ({
    key: "phone2", labelEn: "Other number", labelAr: "رقم آخر", placeholderEn: null, placeholderAr: null,
    required: true, active: true, position: 3, ...over,
  });

  it("refuses an order missing a required field, naming it in the request's language", async () => {
    fieldRows.current = [phone2()];
    placeOrderMock.mockClear();
    const res = await POST(req({ locale: "ar" }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("checkout_field_required");
    expect(body.error).toContain("رقم آخر");
    expect(placeOrderMock).not.toHaveBeenCalled();
  });

  it("refuses a malformed answer", async () => {
    fieldRows.current = [phone2()];
    const res = await POST(req({ checkoutFields: { phone2: "12" } }));
    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("checkout_field_invalid");
  });

  it("passes the answers to placeOrder with their labels, and drops switched-off fields", async () => {
    fieldRows.current = [phone2(), { ...phone2({ key: "custom_1", labelEn: "Floor", labelAr: "الدور", required: false }), active: false }];
    placeOrderMock.mockClear();
    const res = await POST(req({ checkoutFields: { phone2: "01112345678", custom_1: "3" } }));
    expect(res.status).toBe(201);
    const sent = (placeOrderMock.mock.lastCall?.[1] ?? {}) as Record<string, unknown>;
    expect(sent.checkoutAnswers).toEqual([{ key: "phone2", labelEn: "Other number", labelAr: "رقم آخر", value: "01112345678" }]);
  });

  it("sends the tax receipt to the store's email field only when the merchant designated it", async () => {
    const email = (receiptEmail: boolean): CheckoutFieldRow => ({ ...phone2({ key: "email", required: false, labelEn: "Gift recipient's email" }), receiptEmail });
    fieldRows.current = [email(false)];
    await POST(req({ checkoutFields: { email: "friend@gift.co" }, customerEmail: "me@buyer.co" }));
    expect((placeOrderMock.mock.lastCall?.[1] ?? {}).customerEmail).toBe("me@buyer.co");
    fieldRows.current = [email(true)];
    await POST(req({ checkoutFields: { email: "me@buyer.co" }, customerEmail: "other@x.co" }));
    expect((placeOrderMock.mock.lastCall?.[1] ?? {}).customerEmail).toBe("me@buyer.co");
    fieldRows.current = [];
  });

  it("drops the notes when the store switched the notes field off", async () => {
    fieldRows.current = [{ ...phone2({ key: "notes", required: false }), active: false }];
    await POST(req({ notes: "ring twice" }));
    expect((placeOrderMock.mock.lastCall?.[1] ?? {}).notes).toBeUndefined();
    fieldRows.current = [];
  });
});

describe("/api/orders missed orders (G5, #228)", () => {
  it("keeps a refused attempt with the shopper's phone, cart and reason, under the checkout token's session", async () => {
    const { OutOfStockError } = await import("@/server/ordering/errors");
    placeOrderMock.mockImplementationOnce(async () => { throw new OutOfStockError("Pie", "فطيرة"); });
    captureMock.mockClear();
    const checkoutToken = issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE)!;
    const res = await POST(req({ checkoutToken, sessionId: "chosen-by-client", whatsappConsent: true }));
    expect(res.status).toBe(422);
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({
      phone: "01012345678", reason: "refused", reasonDetail: "out_of_stock", whatsappConsent: true,
      sessionId: verifyCheckoutToken("t-1", checkoutToken, CHECKOUT_COOKIE_VALUE)!.sessionId,
    });
  });

  it("keeps nothing for a refusal without this store's checkout token", async () => {
    const { OutOfStockError } = await import("@/server/ordering/errors");
    placeOrderMock.mockImplementationOnce(async () => { throw new OutOfStockError("Pie", "فطيرة"); });
    captureMock.mockClear();
    expect((await POST(req({ sessionId: "victim", checkoutToken: issueCheckoutToken("another-store", CHECKOUT_COOKIE_VALUE) }))).status).toBe(422);
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("keeps an attempt the field registry refused", async () => {
    fieldRows.current = [{ key: "phone2", labelEn: "P2", labelAr: "ه", placeholderEn: null, placeholderAr: null, required: true, active: true, position: 3 }];
    captureMock.mockClear();
    await POST(req({ checkoutToken: issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE) }));
    expect(captureMock.mock.lastCall?.[1]).toMatchObject({ reason: "validation_failed", reasonDetail: "checkout_field_required" });
    fieldRows.current = [];
  });

  it("a placed order captures nothing, and closes the shopper's missed orders on the order's transaction", async () => {
    captureMock.mockClear();
    onPlacedMock.mockClear();
    const checkoutToken = issueCheckoutToken("t-1", CHECKOUT_COOKIE_VALUE)!;
    const res = await POST(req({ checkoutToken, restoreToken: "link-token" }));
    expect(res.status).toBe(201);
    expect(captureMock).not.toHaveBeenCalled();
    expect(onPlacedMock).toHaveBeenCalledWith("t-1", {
      phone: "01012345678", timeZone: "Africa/Cairo", sessionId: verifyCheckoutToken("t-1", checkoutToken, CHECKOUT_COOKIE_VALUE)!.sessionId, restoreToken: "link-token",
    });
    expect(typeof (placeOrderMock.mock.lastCall?.[1] as Record<string, unknown>).onPlaced).toBe("function");
  });
});
