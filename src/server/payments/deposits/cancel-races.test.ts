import { describe, it, expect, afterEach } from "vitest";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { cancelOrderByToken, confirmOrderPayment } from "@/server/ordering/service";
import { PaymentAlreadyResolvedError } from "@/server/payments/offline/errors";
import { PaidOrderNotCancellableError } from "@/server/ordering/errors";
import { DepositNotCancellableError } from "./errors";
import { seedDepositStore, webOrder, holdOrderRow, orderState, DEPOSIT_20 } from "./test-support";

/**
 * Real concurrency against Postgres (#232 review): the merchant confirms an
 * offline deposit while the shopper cancels. Each race is forced open — a
 * rival transaction holds the order row, both callers queue on it in a known
 * order, then the rival lets go.
 */

afterEach(() => setGatewayTransportForTests(null));

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

describe("the shopper cancels while the merchant confirms an offline deposit (#232 review)", () => {
  it("confirm first: the shopper's cancel is refused and the order goes ahead on its deposit", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-RACE-1" });

    const lock = await holdOrderRow(s.tenantId, placed.orderId);
    let confirm!: Promise<Settled<unknown>>;
    let cancel!: Promise<Settled<unknown>>;
    try {
      confirm = settle(confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId));
      await lock.waitForBlocked(1);
      cancel = settle(cancelOrderByToken(s.tenantId, placed.statusToken));
      await lock.waitForBlocked(2);
    } finally {
      await lock.release();
    }
    const [cf, cx] = await Promise.all([confirm, cancel]);

    expect(cf.ok).toBe(true);
    expect(cx.ok).toBe(false);
    if (!cx.ok) expect(cx.error).toBeInstanceOf(DepositNotCancellableError);
    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.order).toMatchObject({ status: "pending", paymentStatus: "partially_paid" });
    expect(st.tenders.map((x) => x.amount)).toEqual([DEPOSIT_20]);
  });

  it("cancel first: the merchant's confirm is refused and no deposit is recorded on the cancelled order", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-RACE-2" });

    const lock = await holdOrderRow(s.tenantId, placed.orderId);
    let cancel!: Promise<Settled<unknown>>;
    let confirm!: Promise<Settled<unknown>>;
    try {
      cancel = settle(cancelOrderByToken(s.tenantId, placed.statusToken));
      await lock.waitForBlocked(1);
      confirm = settle(confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId));
      await lock.waitForBlocked(2);
    } finally {
      await lock.release();
    }
    const [cx, cf] = await Promise.all([cancel, confirm]);

    expect(cx.ok).toBe(true);
    expect(cf.ok).toBe(false);
    if (!cf.ok) expect(cf.error).toBeInstanceOf(PaymentAlreadyResolvedError);
    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.order.status).toBe("cancelled");
    expect(st.tenders).toHaveLength(0);
  });
});

describe("the shopper cannot cancel an order holding confirmed money (#232 review)", () => {
  it("refuses once a transfer on an order without a deposit is confirmed — the store cancels and refunds", async () => {
    const s = await seedDepositStore({ policy: false });
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-FULL" });
    await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    await expect(cancelOrderByToken(s.tenantId, placed.statusToken)).rejects.toBeInstanceOf(PaidOrderNotCancellableError);
    expect((await orderState(s.tenantId, placed.orderId)).order).toMatchObject({ status: "pending", paymentStatus: "paid" });
  });

  it("still lets the shopper cancel while the transfer is only awaiting verification", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-WAIT" });
    expect((await cancelOrderByToken(s.tenantId, placed.statusToken)).status).toBe("cancelled");
    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.tenders).toHaveLength(0);
    expect(st.audits.some((a) => a.action === "payment.deposit_refund_due")).toBe(false);
  });
});
