import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orderItems } from "@/server/ordering/schema";
import { cancelOrderByToken, confirmOrderPayment, transitionStatus } from "@/server/ordering/service";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { PosRefundError } from "@/server/pos/errors";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { refundOrder, voidGatewayPayment } from "@/server/payments/gateway/refunds";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import type { RefundInput } from "@/server/pos/refund";
import { recordBalancePayment } from "./balance";
import { DepositNotCancellableError } from "./errors";
import { seedDepositStore, webOrder, cardDepositOrder, confirmedOfflineDepositOrder, tillWithOpenShift, orderState, type DepositSeed } from "./test-support";
import { addTender } from "@/server/pos/record-sale";

afterEach(() => setGatewayTransportForTests(null));

async function paidDepositOrder(s: DepositSeed) {
  const { orderId, attempt } = await cardDepositOrder(s);
  const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
  expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "applied" });
  return orderId;
}

const actor = (s: DepositSeed) => ({ tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner });

const refund = (orderId: string, payments: RefundInput["payments"], over: Partial<RefundInput> = {}): RefundInput => ({
  orderId, kind: "full", lines: [], payments, reasonCode: "other", clientRefundId: `r-${Math.random()}`, ...over,
});

async function recorded(s: DepositSeed, orderId: string) {
  return withTenant(s.tenantId, (tx) => tx.select({ method: refundPayments.method, amount: refundPayments.amount, gatewayProvider: refundPayments.gatewayProvider })
    .from(refundPayments).innerJoin(refunds, eq(refunds.id, refundPayments.refundId)).where(eq(refunds.orderId, orderId)));
}

const refundCalls = (s: DepositSeed) => s.paymob.sent.filter((r) => r.url.endsWith("/void_refund/refund")).map((r) => (r.body as { amount_cents: number }).amount_cents);

describe("cancelling a deposit order (#232)", () => {
  it("refunds a gateway deposit through the gateway automatically when the store cancels", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await transitionStatus(s.tenantId, orderId, "cancelled", s.ownerId, "Out of stock");
    expect(refundCalls(s)).toEqual([2700]);
    expect(await recorded(s, orderId)).toEqual([{ method: "card", amount: "27.00", gatewayProvider: "paymob" }]);
    expect((await orderState(s.tenantId, orderId)).order).toMatchObject({ status: "cancelled", paymentStatus: "refunded" });
  });

  it("an offline deposit cannot move by itself: the owner is alerted, and the manual refund is recordable on the cancelled order up to the deposit", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-5" });
    await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    await transitionStatus(s.tenantId, placed.orderId, "cancelled", s.ownerId);

    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.audits.find((a) => a.action === "payment.deposit_refund_due")?.metadata).toMatchObject({ amount: "27.00" });
    expect(st.alerts.some((n) => n.entityId === placed.orderId && /deposit/i.test(n.title))).toBe(true);

    await expect(refundOrder(actor(s), refund(placed.orderId, [{ method: "other", amount: 27.01, reference: "IP back" }]))).rejects.toBeInstanceOf(PosRefundError);
    await refundOrder(actor(s), refund(placed.orderId, [{ method: "other", amount: 27, reference: "InstaPay back" }]));
    expect(await recorded(s, placed.orderId)).toEqual([{ method: "other", amount: "27.00", gatewayProvider: null }]);
    expect((await orderState(s.tenantId, placed.orderId)).order.paymentStatus).toBe("refunded");
  });

  it("the shopper cannot cancel once the deposit is confirmed — the store cancels and refunds", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-6" });
    await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    await expect(cancelOrderByToken(s.tenantId, placed.statusToken)).rejects.toBeInstanceOf(DepositNotCancellableError);
    expect((await orderState(s.tenantId, placed.orderId)).order.status).toBe("pending");
  });

  it("refuses refunding a deposit on an order that is still going ahead", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 10 }]))).rejects.toBeInstanceOf(PosRefundError);
    await expect(voidGatewayPayment(actor(s), { orderId, clientRefundId: "v1", reasonCode: "other" })).rejects.toThrow(/deposit/i);
    expect(refundCalls(s)).toEqual([]);
    expect(s.paymob.sent.some((r) => r.url.endsWith("/void_refund/void"))).toBe(false);
  });
});

describe("refunds after full payment split across deposit and balance (#232)", () => {
  async function fullyPaid(s: DepositSeed) {
    const orderId = await paidDepositOrder(s);
    await recordBalancePayment({ tenantId: s.tenantId, userId: s.ownerId }, { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal" });
    return orderId;
  }

  it("bounds a card refund by what was paid online and a cash refund by what was paid in person", async () => {
    const s = await seedDepositStore();
    const orderId = await fullyPaid(s);
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 27.01 }]))).rejects.toBeInstanceOf(PosRefundError);
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "cash", amount: 109.81 }]))).rejects.toBeInstanceOf(PosRefundError);
    expect(refundCalls(s)).toEqual([]);

    const [item] = await withTenant(s.tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, orderId)));
    await refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 20 }], { kind: "partial", lines: [{ orderItemId: item.id, quantity: 1, amount: 20, restock: false }] }));
    await refundOrder(actor(s), refund(orderId, [{ method: "cash", amount: 109.8 }]));
    expect(refundCalls(s)).toEqual([2000]);
    // What is left is online money only: cash is now exhausted, the card can still take 7.00.
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "cash", amount: 1 }]))).rejects.toBeInstanceOf(PosRefundError);
    await refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 7 }]));
    expect(refundCalls(s)).toEqual([2000, 700]);
    expect((await orderState(s.tenantId, orderId)).order.paymentStatus).toBe("refunded");
    expect((await recorded(s, orderId)).map((r) => [r.method, r.amount, r.gatewayProvider]).sort()).toEqual([
      ["card", "20.00", "paymob"], ["card", "7.00", "paymob"], ["cash", "109.80", null],
    ].sort());
  });

  it("refuses one refund that mixes the online deposit and the balance", async () => {
    const s = await seedDepositStore();
    const orderId = await fullyPaid(s);
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 10 }, { method: "cash", amount: 10 }]))).rejects.toThrow(/separately/i);
    expect(refundCalls(s)).toEqual([]);
  });
});

describe("refunds route by how each payment was actually taken (#232 review)", () => {
  it("a balance paid on the card terminal goes back in person, never to Paymob; the online deposit still goes back online", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await recordBalancePayment({ tenantId: s.tenantId, userId: s.ownerId }, { orderId, collectedVia: "card_terminal", reference: "slip 7781", clientPaymentId: "bal" });

    // "Card" alone is ambiguous here — card money came in both ways — so it is refused, and nothing is sent.
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 50 }]))).rejects.toThrow(/Paymob|terminal|in person/i);
    expect(refundCalls(s)).toEqual([]);

    await refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 109.8 }], { source: "in_person" }));
    expect(refundCalls(s)).toEqual([]);
    expect(await recorded(s, orderId)).toEqual([{ method: "card", amount: "109.80", gatewayProvider: null }]);

    // In person is bounded by what was taken in person; the deposit's 27.00 stays online money.
    await expect(refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 1 }], { source: "in_person" }))).rejects.toBeInstanceOf(PosRefundError);
    await refundOrder(actor(s), refund(orderId, [{ method: "card", amount: 27 }], { source: "online" }));
    expect(refundCalls(s)).toEqual([2700]);
    expect((await orderState(s.tenantId, orderId)).order.paymentStatus).toBe("refunded");
  });

  it("a card balance taken at the till on a transfer-deposit order is refunded in person — there is nothing online to send it to", async () => {
    const s = await seedDepositStore();
    const placed = await confirmedOfflineDepositOrder(s);
    const till = await tillWithOpenShift(s);
    await addTender(till, placed.orderId, { method: "card", amount: 109.8, clientPaymentId: "till-card" });

    await refundOrder(actor(s), refund(placed.orderId, [{ method: "card", amount: 109.8 }]));
    expect(refundCalls(s)).toEqual([]);
    expect(await recorded(s, placed.orderId)).toEqual([{ method: "card", amount: "109.80", gatewayProvider: null }]);
    await expect(refundOrder(actor(s), refund(placed.orderId, [{ method: "card", amount: 1 }], { source: "online" }))).rejects.toThrow(/online/i);
    expect(refundCalls(s)).toEqual([]);
  });
});


describe("a card void is refused on a deposit order (#232 review)", () => {
  const voidCalls = (s: DepositSeed) => s.paymob.sent.filter((r) => r.url.endsWith("/void_refund/void"));

  it("after full payment: the deposit and the balance are refunded, never voided", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await recordBalancePayment({ tenantId: s.tenantId, userId: s.ownerId }, { orderId, collectedVia: "courier", reference: "Courier Ali", clientPaymentId: "bal" });
    await expect(voidGatewayPayment(actor(s), { orderId, clientRefundId: "v-paid", reasonCode: "other" })).rejects.toThrow(/deposit/i);
    expect(voidCalls(s)).toEqual([]);
    expect(await recorded(s, orderId)).toEqual([]);
    expect((await orderState(s.tenantId, orderId)).tenders.every((t) => t.status !== "voided")).toBe(true);
  });

  it("after the store cancels: the deposit went back as a refund, and a void is still refused", async () => {
    const s = await seedDepositStore();
    const orderId = await paidDepositOrder(s);
    await transitionStatus(s.tenantId, orderId, "cancelled", s.ownerId);
    await expect(voidGatewayPayment(actor(s), { orderId, clientRefundId: "v-cancel", reasonCode: "other" })).rejects.toThrow(/deposit/i);
    expect(voidCalls(s)).toEqual([]);
    expect(refundCalls(s)).toEqual([2700]);
  });
});
