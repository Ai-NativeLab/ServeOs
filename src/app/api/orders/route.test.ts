import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";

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

const scheduleMock = vi.fn();
vi.mock("@/server/tracking/schedule", () => ({ scheduleRelayDrain: (id: string) => scheduleMock(id) }));

const cookieJar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (cookieJar.has(k) ? { value: cookieJar.get(k) } : undefined) }),
}));

import { POST } from "./route";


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

describe("/api/orders attribution and consent (G1)", () => {
  const sent = () => (placeOrderMock.mock.lastCall?.[1] ?? {}) as { attribution?: { data: Record<string, unknown> | null; adConsent: boolean; relay: Record<string, unknown> | null } };
  const withHeaders = (body: Record<string, unknown>) => {
    const r = req(body);
    r.headers.set("x-forwarded-for", "41.33.1.2");
    r.headers.set("user-agent", "Mozilla/5.0");
    r.headers.set("host", "roma.serveos.tech");
    r.headers.set("referer", "https://roma.serveos.tech/checkout");
    return r;
  };

  it("forwards the browser's attribution re-sanitised, and no relay context without consent", async () => {
    cookieJar.clear();
    scheduleMock.mockClear();
    await POST(withHeaders({ attribution: { utmSource: "facebook", utmCampaign: "x".repeat(900), referrer: "javascript:1" }, adConsent: true }));
    expect(scheduleMock).not.toHaveBeenCalled();
    const a = sent().attribution!;
    expect(a.adConsent).toBe(false);
    expect(a.relay).toBeNull();
    expect(a.data).toMatchObject({ utmSource: "facebook", referrer: null });
    expect((a.data!.utmCampaign as string).length).toBe(200);
  });

  it("takes consent from the shopper's cookie only, and then captures the relay context", async () => {
    cookieJar.clear();
    cookieJar.set("serveos_consent", "granted");
    cookieJar.set("_fbp", "fb.1.1700000000000.42");
    scheduleMock.mockClear();
    await POST(withHeaders({}));
    expect(scheduleMock).toHaveBeenCalledWith("t-1");
    expect(sent().attribution).toMatchObject({
      data: null, adConsent: true,
      relay: { clientIp: "41.33.1.2", userAgent: "Mozilla/5.0", fbp: "fb.1.1700000000000.42", eventSourceUrl: "https://roma.serveos.tech/checkout" },
    });
    cookieJar.clear();
  });

  it("after a withdrawal (consent cookie `denied`), relays nothing even with vendor cookies still present", async () => {
    cookieJar.clear();
    cookieJar.set("serveos_consent", "denied");
    cookieJar.set("_fbp", "fb.1.1700000000000.42");
    scheduleMock.mockClear();
    await POST(withHeaders({}));
    expect(scheduleMock).not.toHaveBeenCalled();
    expect(sent().attribution).toMatchObject({ adConsent: false, relay: null });
    cookieJar.clear();
  });

  it("passes the first-party visitor id from its cookie, with or without consent", async () => {
    cookieJar.clear();
    cookieJar.set("serveos_vid", "6abc82ca-4a3a-4391-98ba-0317a8471234");
    await POST(withHeaders({ visitorId: "11111111-2222-4333-8444-555555555555" }));
    expect(sent().attribution).toMatchObject({ adConsent: false, visitorId: "6abc82ca-4a3a-4391-98ba-0317a8471234" });
    cookieJar.set("serveos_vid", "forged; x");
    await POST(withHeaders({}));
    expect(sent().attribution).toMatchObject({ visitorId: null });
    cookieJar.clear();
  });
});
