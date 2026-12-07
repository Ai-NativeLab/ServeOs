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
import { getTenantBySlug } from "@/server/tenancy";


const req = (body: Record<string, unknown>) =>
  new NextRequest("http://localhost/api/orders", {
    method: "POST",
    // Well-formed ids: since #176 the route refuses anything else on shape alone.
    body: JSON.stringify({ slug: "roma", branchId: "0b0e8c55-7d0c-4f43-9d5f-2f6a3a1e9c01", fulfillmentType: "pickup",
      customerName: "C", customerPhone: "01012345678",
      lines: [{ productId: "5a7c2f10-1e2d-4b3c-8a4f-6d7e8f9a0b02", quantity: 1, selectedOptionIds: [] }], ...body }),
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

describe("/api/orders id shape (#176)", () => {
  const BRANCH = "0b0e8c55-7d0c-4f43-9d5f-2f6a3a1e9c01";
  const PRODUCT = "5a7c2f10-1e2d-4b3c-8a4f-6d7e8f9a0b02";
  const line = (over: Record<string, unknown> = {}) => ({ productId: PRODUCT, quantity: 1, selectedOptionIds: [], ...over });
  const refused = async (body: Record<string, unknown>, field: string) => {
    placeOrderMock.mockClear();
    vi.mocked(getTenantBySlug).mockClear();
    const res = await POST(req({ branchId: BRANCH, lines: [line()], ...body }));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "invalid_id", field });
    // Refused on shape alone: no tenant lookup, no order query.
    expect(getTenantBySlug).not.toHaveBeenCalled();
    expect(placeOrderMock).not.toHaveBeenCalled();
  };

  it("refuses a productId that is not a UUID with 422 before any query runs", async () => {
    await refused({ lines: [line({ productId: "not-a-uuid" })] }, "lines.productId");
  });

  it("refuses a branchId that is not a UUID with 422 before any query runs", async () => {
    await refused({ branchId: "not-a-uuid" }, "branchId");
  });

  it("refuses a missing branchId rather than querying for the empty string", async () => {
    await refused({ branchId: undefined }, "branchId");
  });

  it.each([
    ["areaId", { areaId: "nope" }, "areaId"],
    ["variantId", { lines: [line({ variantId: "nope" })] }, "lines.variantId"],
    ["selectedOptionIds", { lines: [line({ selectedOptionIds: ["nope"] })] }, "lines.selectedOptionIds"],
  ])("refuses a malformed optional %s", async (_name, body, field) => {
    await refused(body, field);
  });

  it("places the order when every id is a UUID and the optional ones are absent", async () => {
    placeOrderMock.mockClear();
    const res = await POST(req({ branchId: BRANCH, lines: [line()] }));
    expect(res.status).toBe(201);
    expect(placeOrderMock).toHaveBeenCalledOnce();
  });
});
