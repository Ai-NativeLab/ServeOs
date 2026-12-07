import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { placeOrder, transitionStatus, cancelOrderByToken } from "@/server/ordering/service";
import { gatewayRefundAttempts, paymentAttempts } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, paymobCallback } from "./test-support";

/**
 * A paid online order that is then cancelled or rejected (#49 review): the
 * money goes back through the gateway, or the owner is told it did not.
 */

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

async function placed(s: Seed) {
  const p = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card",
  });
  await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
  return { ...p, attempt };
}

async function paid(s: Seed) {
  const p = await placed(s);
  const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: p.attempt.gatewayOrderId!, amountMinor: p.attempt.amountMinor, isLive: true }));
  expect(r.outcome).toBe("applied");
  return p;
}

async function state(s: Seed, orderId: string) {
  return withTenant(s.tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    refunds: await tx.select().from(refunds).where(eq(refunds.orderId, orderId)),
    refundPayments: await tx.select({ rp: refundPayments }).from(refundPayments).innerJoin(refunds, eq(refunds.id, refundPayments.refundId)).where(eq(refunds.orderId, orderId)),
    attempts: await tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.orderId, orderId)),
    audits: await tx.select().from(auditEvents).where(eq(auditEvents.entityId, orderId)),
    alerts: await tx.select().from(notifications).where(eq(notifications.entityId, orderId)),
  }));
}

const refundCalls = (s: Seed) => s.paymob.sent.filter((r) => r.url.includes("/api/acceptance/void_refund/refund"));

describe("the store cancels or rejects a paid online order", () => {
  it("cancelling refunds the payment in full through the gateway", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await paid(s);
    await transitionStatus(s.tenantId, p.orderId, "cancelled", s.ownerId, "out of stock");
    const st = await state(s, p.orderId);
    expect(refundCalls(s)).toHaveLength(1);
    expect(refundCalls(s)[0].body).toMatchObject({ amount_cents: p.attempt.amountMinor });
    expect(st.order).toMatchObject({ status: "cancelled", paymentStatus: "refunded" });
    expect(st.refunds).toHaveLength(1);
    expect(st.refundPayments[0].rp).toMatchObject({ method: "card", gatewayProvider: "paymob" });
    expect(st.attempts[0]).toMatchObject({ status: "recorded", kind: "refund" });
  });

  it("rejecting does the same", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await paid(s);
    await transitionStatus(s.tenantId, p.orderId, "rejected", s.ownerId);
    expect((await state(s, p.orderId)).order).toMatchObject({ status: "rejected", paymentStatus: "refunded" });
    expect(refundCalls(s)).toHaveLength(1);
  });

  it("when the gateway declines, the order stays cancelled, nothing is recorded, and the owner is alerted", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await paid(s);
    s.paymob.action = "declined";
    const order = await transitionStatus(s.tenantId, p.orderId, "cancelled", s.ownerId);
    expect(order.status).toBe("cancelled");
    const st = await state(s, p.orderId);
    expect(st.order.paymentStatus).toBe("paid");
    expect(st.refunds).toHaveLength(0);
    expect(st.audits.some((a) => a.action === "payment.gateway_cancel_refund_failed")).toBe(true);
    expect(st.alerts.some((n) => n.type === "system_alert" && /refund/i.test(n.title))).toBe(true);
  });

  it("an unpaid online order is cancelled without any gateway call", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await placed(s);
    await transitionStatus(s.tenantId, p.orderId, "cancelled", s.ownerId);
    expect(refundCalls(s)).toHaveLength(0);
  });
});

describe("the shopper cannot self-cancel once money is involved", () => {
  it("is refused once the payment is confirmed", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await paid(s);
    await expect(cancelOrderByToken(s.tenantId, p.statusToken)).rejects.toMatchObject({ code: "online_payment_not_cancellable" });
    expect((await state(s, p.orderId)).order.status).toBe("pending");
  });

  it("is refused while a payment is in flight at the gateway", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await placed(s);
    await expect(cancelOrderByToken(s.tenantId, p.statusToken)).rejects.toMatchObject({ code: "online_payment_not_cancellable" });
  });

  it("is allowed when no payment ever started", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await placed(s);
    await withTenant(s.tenantId, (tx) => tx.update(paymentAttempts).set({ status: "failed" }).where(eq(paymentAttempts.orderId, p.orderId)));
    await expect(cancelOrderByToken(s.tenantId, p.statusToken)).resolves.toMatchObject({ status: "cancelled" });
  });
});
