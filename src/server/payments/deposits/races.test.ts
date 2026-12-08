import { describe, it, expect, afterEach } from "vitest";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import { transitionStatus } from "@/server/ordering/service";
import { addTender } from "@/server/pos/record-sale";
import { recordBalancePayment } from "./balance";
import { depositRefundSplit } from "./refund-sources";
import {
  seedDepositStore, webOrder, cardDepositOrder, confirmedOfflineDepositOrder, tillWithOpenShift, holdOrderRow, orderState,
  ONE_ITEM_TOTAL, DEPOSIT_20, type DepositSeed,
} from "./test-support";

/**
 * Real concurrency against Postgres (#232 review). Each race is forced open:
 * a rival transaction holds the order row, both callers are started and left
 * blocked on it in a known order, then the rival lets go.
 */

afterEach(() => setGatewayTransportForTests(null));

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

async function paidDepositOrder(s: DepositSeed) {
  const { orderId, attempt } = await cardDepositOrder(s);
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
  expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "applied" });
  return orderId;
}

const minor = (v: string) => Math.round(Number(v) * 100);
const paidMinor = (tenders: { amount: string }[]) => tenders.reduce((n, t) => n + minor(t.amount), 0);

describe("recording the balance from the dashboard and the till at once (#232 review)", () => {
  it("records it once: the till's tender is refused, the tenders sum to the total, the by-hand ceiling is the balance", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    const till = await tillWithOpenShift(s);

    const lock = await holdOrderRow(s.tenantId, orderId);
    let dashboard!: Promise<Settled<unknown>>;
    let counter!: Promise<Settled<unknown>>;
    try {
      dashboard = settle(recordBalancePayment({ tenantId: s.tenantId, userId: s.ownerId }, { orderId, collectedVia: "card_terminal", reference: "terminal 4411", clientPaymentId: "dash-bal" }));
      await lock.waitForBlocked(1);
      counter = settle(addTender(till, orderId, { method: "card", amount: 109.8, clientPaymentId: "till-bal" }));
      await lock.waitForBlocked(2);
    } finally {
      await lock.release();
    }
    const [d, c] = await Promise.all([dashboard, counter]);

    expect(d.ok).toBe(true);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(String((c.error as Error).message)).toMatch(/exceeds|paid/i);
    const st = await orderState(s.tenantId, orderId);
    expect(paidMinor(st.tenders)).toBe(minor(ONE_ITEM_TOTAL));
    expect(st.order.paymentStatus).toBe("paid");
    // The by-hand refund ceiling is the balance actually taken, not twice it.
    expect(await depositRefundSplit(s.tenantId, orderId)).toEqual({ online: 27, inPerson: 109.8 });
  });
});

describe("a cash tender at the till while the store cancels (#232 review)", () => {
  it("refuses the tender once the cancel has committed: no cash lands on a cancelled order", async () => {
    const s = await seedDepositStore();
    const placed = await confirmedOfflineDepositOrder(s);
    const till = await tillWithOpenShift(s);

    const lock = await holdOrderRow(s.tenantId, placed.orderId);
    let cancel!: Promise<Settled<unknown>>;
    let tender!: Promise<Settled<unknown>>;
    try {
      cancel = settle(transitionStatus(s.tenantId, placed.orderId, "cancelled", s.ownerId, "Customer no-show"));
      await lock.waitForBlocked(1);
      tender = settle(addTender(till, placed.orderId, { method: "cash", amount: 109.8, tenderedAmount: 110, clientPaymentId: "till-cash" }));
      await lock.waitForBlocked(2);
    } finally {
      await lock.release();
    }
    const [cx, t] = await Promise.all([cancel, tender]);

    expect(cx.ok).toBe(true);
    expect(t.ok).toBe(false);
    if (!t.ok) expect(String((t.error as Error).message)).toMatch(/cancelled/i);
    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.order.status).toBe("cancelled");
    expect(st.tenders.map((x) => [x.method, x.amount])).toEqual([["other", DEPOSIT_20]]);
    expect(st.tenders.some((x) => x.method === "cash")).toBe(false);
    // The confirmed deposit is flagged for a manual refund — and only the deposit.
    expect(st.audits.filter((a) => a.action === "payment.deposit_refund_due").map((a) => (a.metadata as { amount: string }).amount)).toEqual(["27.00"]);
  });

  it("refuses a tender on any cancelled order, deposit or not", async () => {
    const s = await seedDepositStore({ policy: false });
    const placed = await webOrder(s, { paymentMethod: "cash" });
    const till = await tillWithOpenShift(s);
    await transitionStatus(s.tenantId, placed.orderId, "cancelled", s.ownerId);
    await expect(addTender(till, placed.orderId, { method: "cash", amount: 10, clientPaymentId: "late" })).rejects.toThrow(/cancelled/i);
    expect((await orderState(s.tenantId, placed.orderId)).tenders).toHaveLength(0);
  });
});
