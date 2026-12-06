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

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

import { POST } from "./route";
import { OrderFieldTooLongError, OrderListTooLongError } from "@/server/ordering/errors";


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

describe("/api/orders field length bounds (#177)", () => {
  it("answers 422 with a code and a localized message when placeOrder refuses an over-long field", async () => {
    placeOrderMock.mockRejectedValueOnce(new OrderFieldTooLongError("customerName", 120));
    const res = await POST(req({ customerName: "A".repeat(20_000), locale: "ar" }));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe("field_too_long");
    expect(body.error).toContain("120");
    // The full value reaches the service untruncated — it refuses, the route never trims.
    expect((placeOrderMock.mock.lastCall?.[1] ?? {}).customerName).toHaveLength(20_000);
  });

  it.each([
    ["lines", "too_many_lines"],
    ["selectedOptionIds", "too_many_options"],
  ] as const)("answers 422 with its own code when placeOrder refuses too many %s", async (list, code) => {
    placeOrderMock.mockRejectedValueOnce(new OrderListTooLongError(list, 200));
    const res = await POST(req({ customerName: "Ahmed" }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code, error: expect.stringContaining("200") });
  });
});

