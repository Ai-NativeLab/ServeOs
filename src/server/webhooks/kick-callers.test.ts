import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { recordSale } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { placeOrder } from "@/server/ordering/service";

/**
 * Every write that can queue an order webhook asks for a short, tenant-only
 * drain after its response (#262 review), so a POS sale or a dashboard status
 * change reaches the receiver in seconds rather than at the next worker tick.
 * The drain itself is tested in drain.test.ts; this pins the callers.
 */
const kicked = vi.fn();
vi.mock("@/server/webhooks/kick", () => ({ scheduleWebhookDrain: (tenantId: string) => kicked(tenantId) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest" }) }));
let currentUser: { tenantId: string; user: { id: string }; roleKeys: string[] } | null = null;
vi.mock("@/app/dashboard/orders-permission", () => ({ requireOrdersPermission: async () => currentUser }));

beforeEach(() => { kicked.mockReset(); });

function posReq(url: string, auth: { deviceToken: string; cashierToken: string }, body: unknown) {
  return new NextRequest(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${auth.deviceToken}`, "X-POS-Cashier": auth.cashierToken, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("writes that queue order webhooks kick a tenant-only drain after the response", () => {
  it("a POS sale and a later POS tender", async () => {
    const { POST } = await import("@/app/api/pos/v1/sales/route");
    const { POST: POST_PAYMENT } = await import("@/app/api/pos/v1/sales/[id]/payments/route");
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    const res = await POST(posReq("http://x/api/pos/v1/sales", s, {
      clientOrderId: "kick-1", expectedTotal: s.total,
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
      payments: [{ clientPaymentId: "p1", method: "cash", amount: s.total }],
    }));
    expect(res.status).toBe(200);
    expect(kicked).toHaveBeenCalledWith(s.tenantId);

    kicked.mockReset();
    const partial = await recordSale(s.ctx, {
      clientOrderId: "kick-2", expectedTotal: s.total,
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
      payments: [{ clientPaymentId: "p2", method: "cash", amount: 1 }],
    });
    const paid = await POST_PAYMENT(
      posReq(`http://x/api/pos/v1/sales/${partial.orderId}/payments`, s, { clientPaymentId: "p3", method: "cash", amount: s.total - 1 }),
      { params: Promise.resolve({ id: partial.orderId }) },
    );
    expect(paid.status).toBe(200);
    expect(kicked).toHaveBeenCalledWith(s.tenantId);
  });

  it("a POS status change, a dashboard status change and mark-paid", async () => {
    const { POST: POST_STATUS } = await import("@/app/api/pos/v1/orders/status/route");
    const { transitionOrderAction, markPaidAction } = await import("@/app/dashboard/orders/[id]/actions");
    const s = await seedPosContext("owner");
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "M", customerPhone: "01012345678",
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
    });
    const viaPos = await POST_STATUS(new NextRequest("http://x/api/pos/v1/orders/status", {
      method: "POST", headers: { Authorization: `Bearer ${s.deviceToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ orderId: placed.orderId, toStatus: "confirmed" }),
    }));
    expect(viaPos.status).toBe(200);
    expect(kicked).toHaveBeenCalledWith(s.tenantId);

    kicked.mockReset();
    currentUser = { tenantId: s.tenantId, user: { id: s.ctx.cashierUserId }, roleKeys: ["owner"] };
    expect(await transitionOrderAction(placed.orderId, "preparing")).toBeUndefined();
    expect(kicked).toHaveBeenCalledWith(s.tenantId);

    kicked.mockReset();
    expect(await markPaidAction(placed.orderId)).toBeUndefined();
    expect(kicked).toHaveBeenCalledWith(s.tenantId);
  });

  it("does not kick when the write was refused", async () => {
    const { transitionOrderAction } = await import("@/app/dashboard/orders/[id]/actions");
    const s = await seedPosContext("owner");
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "M", customerPhone: "01012345678",
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
    });
    currentUser = { tenantId: s.tenantId, user: { id: s.ctx.cashierUserId }, roleKeys: ["owner"] };
    expect(await transitionOrderAction(placed.orderId, "completed")).toHaveProperty("error");
    expect(kicked).not.toHaveBeenCalled();
  });
});
