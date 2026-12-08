import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { recordSale, addTender } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, cancelOrderByToken, transitionStatus } from "@/server/ordering/service";
import { issueRefund } from "@/server/pos/refund";
import { webhookEvents } from "./schema";
import { createWebhookEndpoint } from "./endpoints";

/**
 * Order events must describe the order as committed: a POS sale settles its
 * payment inside the same transaction that places the order, so the
 * `order.created` payload has to be built after that, and a sale or tender
 * that settles the bill is an `order.paid` (#262 review).
 */
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

async function posStore(events: string[]) {
  const s = await seedPosContext("owner");
  await openShiftForCtx(s.ctx);
  await createWebhookEndpoint(s.tenantId, { url: "https://hooks.example.com/x", events, personalDataAcknowledged: true }, {
    actorUserId: s.ctx.cashierUserId, actorType: "user", roleKey: "owner", fingerprint: emptyFingerprint(),
  }, publicDns);
  return s;
}

type OrderPayload = {
  order: { id: string; payment_status: string; status: string; status_history?: { from: string | null; to: string }[] };
  previous_status?: string; previous_payment_status?: string; refund?: { id: string; kind: string; total_amount: string };
};

async function eventsOf(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(webhookEvents));
  return rows.map((r) => ({ type: r.type, data: r.payload as OrderPayload }));
}

const line = (productId: string) => [{ productId, quantity: 1, selectedOptionIds: [] as string[] }];

describe("POS sales emit the order as committed", () => {
  it("a fully paid sale: order.created says paid, and order.paid follows", async () => {
    const s = await posStore(["order.created", "order.paid"]);
    const sale = await recordSale(s.ctx, {
      clientOrderId: "evt-paid", lines: line(s.productId), expectedTotal: s.total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: s.total }],
    });
    const evs = await eventsOf(s.tenantId);
    const created = evs.find((e) => e.type === "order.created")!;
    expect(created.data.order).toMatchObject({ id: sale.orderId, payment_status: "paid" });
    const paid = evs.filter((e) => e.type === "order.paid");
    expect(paid).toHaveLength(1);
    expect(paid[0].data.order).toMatchObject({ id: sale.orderId, payment_status: "paid" });
  });

  it("a part-paid sale: order.created says partially_paid and no order.paid until a tender settles it, once", async () => {
    const s = await posStore(["order.created", "order.paid"]);
    const sale = await recordSale(s.ctx, {
      clientOrderId: "evt-part", lines: line(s.productId), expectedTotal: s.total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: 1 }],
    });
    let evs = await eventsOf(s.tenantId);
    expect(evs.map((e) => e.type)).toEqual(["order.created"]);
    expect(evs[0].data.order.payment_status).toBe("partially_paid");

    const rest = { clientPaymentId: "p2", method: "cash" as const, amount: s.total - 1 };
    await addTender(s.ctx, sale.orderId, rest);
    await addTender(s.ctx, sale.orderId, rest); // a retried tender is idempotent and emits nothing more
    evs = await eventsOf(s.tenantId);
    const paid = evs.filter((e) => e.type === "order.paid");
    expect(paid).toHaveLength(1);
    expect(paid[0].data.order.payment_status).toBe("paid");
  });
});

describe("status and refund events", () => {
  it("a customer self-cancel is an order.status_changed", async () => {
    const s = await posStore(["order.status_changed"]);
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "M", customerPhone: "01012345678", lines: line(s.productId),
    });
    await cancelOrderByToken(s.tenantId, placed.statusToken);
    const [ev] = await eventsOf(s.tenantId);
    expect(ev.type).toBe("order.status_changed");
    expect(ev.data).toMatchObject({ previous_status: "pending", order: { id: placed.orderId, status: "cancelled" } });
  });

  it("order payloads carry status_history, as documented", async () => {
    const s = await posStore(["order.created", "order.status_changed"]);
    const placed = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "M", customerPhone: "01012345678", lines: line(s.productId),
    });
    await transitionStatus(s.tenantId, placed.orderId, "confirmed", s.ctx.cashierUserId);
    const evs = await eventsOf(s.tenantId);
    const changed = evs.find((e) => e.type === "order.status_changed")!;
    expect(changed.data.order.status_history).toEqual([
      expect.objectContaining({ to: "pending" }),
      expect.objectContaining({ from: "pending", to: "confirmed" }),
    ]);
    expect(evs.find((e) => e.type === "order.created")!.data.order.status_history).toEqual([expect.objectContaining({ to: "pending" })]);
  });

  it("a refund (POS or dashboard) is an order.refunded with the previous payment status", async () => {
    const s = await posStore(["order.refunded"]);
    const sale = await recordSale(s.ctx, {
      clientOrderId: "evt-refund", lines: line(s.productId), expectedTotal: s.total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: s.total }],
    });
    const refund = await issueRefund(
      { tenantId: s.tenantId, branchId: s.ctx.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      { orderId: sale.orderId, kind: "full", lines: [], payments: [{ method: "cash", amount: s.total }], reasonCode: "customer_changed_mind", clientRefundId: "r1" },
    );
    const [ev] = await eventsOf(s.tenantId);
    expect(ev.type).toBe("order.refunded");
    expect(ev.data).toMatchObject({
      previous_payment_status: "paid",
      order: { id: sale.orderId, payment_status: "refunded" },
      refund: { id: refund.refundId, kind: "full" },
    });
  });
});
