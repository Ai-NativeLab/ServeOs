import { describe, it, expect, afterEach } from "vitest";
import { confirmOrderPayment, rejectOrderPayment } from "@/server/ordering/service";
import { setGatewayTransportForTests } from "@/server/payments/gateway/registry";
import { ingestGatewayWebhook } from "@/server/payments/gateway/webhook";
import { paymobCallback } from "@/server/payments/gateway/test-support";
import { DepositPaymentMethodError } from "./errors";
import { seedDepositStore, webOrder, cardDepositOrder, orderState, ONE_ITEM_TOTAL, DEPOSIT_20 } from "./test-support";

afterEach(() => setGatewayTransportForTests(null));

describe("checkout with a deposit (#232)", () => {
  it("stores the deposit on a web order the policy covers, from the server's own total", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s);
    const { order } = await orderState(s.tenantId, placed.orderId);
    expect(order.total).toBe(ONE_ITEM_TOTAL);
    expect(order.depositAmount).toBe(DEPOSIT_20);
    expect(order.paymentStatus).toBe("unpaid");
    expect(order.paymentDueAt).not.toBeNull();
  });

  it("changes nothing for a store without a policy, with the policy off, below the minimum or for an excluded fulfilment", async () => {
    for (const [opts, over] of [
      [{ policy: false }, {}],
      [{ enabled: false }, {}],
      [{ minOrderTotal: "136.81" }, {}],
      [{ pickup: false }, {}],
    ] as const) {
      const s = await seedDepositStore(opts);
      const placed = await webOrder(s, over);
      const { order } = await orderState(s.tenantId, placed.orderId);
      expect(order.depositAmount).toBeNull();
    }
  });

  it("refuses cash when a deposit applies and writes nothing", async () => {
    const s = await seedDepositStore();
    await expect(webOrder(s, { paymentMethod: "cash" })).rejects.toBeInstanceOf(DepositPaymentMethodError);
    const err = new DepositPaymentMethodError();
    expect(err.messageFor("en")).toMatch(/deposit/i);
    expect(err.messageFor("ar")).not.toBe(err.messageFor("en"));
  });

  it("still sells for cash when the order is below the minimum", async () => {
    const s = await seedDepositStore({ minOrderTotal: "500" });
    const placed = await webOrder(s, { paymentMethod: "cash" });
    expect((await orderState(s.tenantId, placed.orderId)).order.depositAmount).toBeNull();
  });

  it("never takes a deposit at the till", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "cash", channel: "pos", cashierUserId: s.ownerId });
    expect((await orderState(s.tenantId, placed.orderId)).order.depositAmount).toBeNull();
  });

  it("sends the shopper to the gateway for the deposit, not the total", async () => {
    const s = await seedDepositStore();
    const { attempt } = await cardDepositOrder(s);
    expect(attempt.amount).toBe(DEPOSIT_20);
    expect(attempt.amountMinor).toBe(2700);
    const intention = s.paymob.sent.find((r) => r.url.endsWith("/v1/intention/"));
    expect(intention?.body).toMatchObject({ amount: 2700, items: [{ amount: 2700, quantity: 1 }] });
  });

  it("a verified capture of the deposit makes the order partially paid with one tender of the deposit", async () => {
    const s = await seedDepositStore();
    const { orderId, attempt } = await cardDepositOrder(s);
    const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: 2700 });
    expect(await ingestGatewayWebhook("paymob", call)).toEqual({ http: 200, outcome: "applied", orderId });
    const st = await orderState(s.tenantId, orderId);
    expect(st.order.paymentStatus).toBe("partially_paid");
    expect(st.tenders).toHaveLength(1);
    expect(st.tenders[0]).toMatchObject({ method: "card", amount: DEPOSIT_20, status: "captured" });
    expect(st.audits.find((a) => a.action === "payment.gateway_captured")?.metadata).toMatchObject({ amount: DEPOSIT_20, deposit: true });
  });

  it("a payment of the full total against a deposit attempt is flagged, never applied", async () => {
    const s = await seedDepositStore();
    const { orderId, attempt } = await cardDepositOrder(s);
    const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: 13680 });
    expect(await ingestGatewayWebhook("paymob", call)).toMatchObject({ outcome: "flagged:amount_mismatch" });
    const st = await orderState(s.tenantId, orderId);
    expect(st.order.paymentStatus).toBe("unpaid");
    expect(st.tenders).toHaveLength(0);
  });

  it("an offline-proof deposit waits for the merchant; confirming records the deposit as a tender", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-777" });
    let st = await orderState(s.tenantId, placed.orderId);
    expect(st.order).toMatchObject({ paymentStatus: "pending_verification", depositAmount: DEPOSIT_20, paymentDueAt: null });

    await confirmOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    st = await orderState(s.tenantId, placed.orderId);
    expect(st.order.paymentStatus).toBe("partially_paid");
    expect(st.tenders).toHaveLength(1);
    expect(st.tenders[0]).toMatchObject({ method: "other", amount: DEPOSIT_20, reference: "instapay:IP-777", takenByUserId: s.ownerId, clientPaymentId: `deposit:${placed.orderId}` });
    expect(st.audits.find((a) => a.action === "payment.confirmed")?.metadata).toMatchObject({ deposit: DEPOSIT_20 });
  });

  it("rejecting an offline deposit cancels the order with nothing received", async () => {
    const s = await seedDepositStore();
    const placed = await webOrder(s, { paymentMethod: "instapay", paymentReference: "IP-778" });
    await rejectOrderPayment(s.tenantId, placed.orderId, s.ownerId);
    const st = await orderState(s.tenantId, placed.orderId);
    expect(st.order).toMatchObject({ status: "cancelled", paymentStatus: "unpaid" });
    expect(st.tenders).toHaveLength(0);
  });
});
