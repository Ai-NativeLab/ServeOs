import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { refunds } from "@/server/pos/refund-schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder } from "@/server/ordering/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import type { RefundActor } from "@/server/pos/refund";
import { gatewayRefundAttempts, paymentAttempts } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { refundOrder, resolveGatewayRefundAttempt, listUnsettledGatewayRefunds, REFUND_RESOLVE_MIN_AGE_MS } from "./refunds";
import { runPaymentsWorker } from "./worker";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, paymobCallback } from "./test-support";

/** #49 review: a refund stuck in `unknown` no longer blocks the order forever. */

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

async function paidOrder(s: Seed) {
  const p = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card",
  });
  await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "mona@example.com" });
  const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
  expect((await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: a.gatewayOrderId!, amountMinor: a.amountMinor }))).outcome).toBe("applied");
  const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, p.orderId)));
  return { orderId: p.orderId, total: Number(o.total), branchId: o.branchId };
}

const actorFor = (s: Seed, branchId: string): RefundActor => ({ tenantId: s.tenantId, branchId, actorUserId: s.ownerId, permissions: ROLE_PERMISSIONS.owner });
const refundCalls = (s: Seed) => s.paymob.sent.filter((r) => r.url.includes("/void_refund/refund"));

async function unknownRefund(s: Seed, o: { orderId: string; total: number; branchId: string }, action: "timeout" | "timeout_after_success") {
  s.paymob.action = action;
  await expect(refundOrder(actorFor(s, o.branchId), {
    orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: `u-${action}`,
  })).rejects.toMatchObject({ kind: "unknown" });
  s.paymob.action = "ok";
  const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.orderId, o.orderId)));
  expect(a.status).toBe("unknown");
  return a;
}

async function read(s: Seed, orderId: string) {
  return withTenant(s.tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    refunds: await tx.select().from(refunds).where(eq(refunds.orderId, orderId)),
    attempts: await tx.select().from(gatewayRefundAttempts).where(eq(gatewayRefundAttempts.orderId, orderId)),
    audits: await tx.select().from(auditEvents).where(eq(auditEvents.entityId, orderId)),
  }));
}

describe("the payments worker settles unknown refunds through the transaction inquiry", () => {
  it("Paymob did refund it: the refund is recorded, without asking Paymob to refund again", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    await unknownRefund(s, o, "timeout_after_success");
    expect(await listUnsettledGatewayRefunds(s.tenantId, o.orderId)).toHaveLength(1);
    await runPaymentsWorker();
    const st = await read(s, o.orderId);
    expect(st.attempts[0].status).toBe("recorded");
    expect(st.refunds).toHaveLength(1);
    expect(st.order.paymentStatus).toBe("refunded");
    expect(refundCalls(s)).toHaveLength(1);
    expect(await listUnsettledGatewayRefunds(s.tenantId, o.orderId)).toHaveLength(0);
  });

  it("Paymob did not refund it: once old enough, the reservation is released and a new refund can go through", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    await unknownRefund(s, o, "timeout");
    // Too young to call "not refunded": a slow refund may still be processing.
    await runPaymentsWorker();
    expect((await read(s, o.orderId)).attempts[0].status).toBe("unknown");
    await runPaymentsWorker(new Date(Date.now() + REFUND_RESOLVE_MIN_AGE_MS + 1000));
    const st = await read(s, o.orderId);
    expect(st.attempts[0].status).toBe("released");
    expect(st.refunds).toHaveLength(0);
    expect(st.audits.some((a) => a.action === "payment.gateway_refund_released")).toBe(true);
    await expect(refundOrder(actorFor(s, o.branchId), {
      orderId: o.orderId, kind: "full", lines: [], payments: [{ method: "card", amount: o.total }], reasonCode: "customer_changed_mind", clientRefundId: "after-release",
    })).resolves.toMatchObject({ paymentStatus: "refunded" });
  });

  it("leaves it unknown while Paymob cannot be reached", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    await unknownRefund(s, o, "timeout");
    s.paymob.inquiry = "timeout";
    await runPaymentsWorker(new Date(Date.now() + REFUND_RESOLVE_MIN_AGE_MS + 1000));
    expect((await read(s, o.orderId)).attempts[0].status).toBe("unknown");
  });
});

describe("the owner resolves an unknown refund by hand, audited", () => {
  it("marked refunded: recorded as a refund", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    const a = await unknownRefund(s, o, "timeout_after_success");
    await resolveGatewayRefundAttempt({ tenantId: s.tenantId, userId: s.ownerId }, a.id, "refunded");
    const st = await read(s, o.orderId);
    expect(st.attempts[0]).toMatchObject({ status: "recorded", resolvedByUserId: s.ownerId });
    expect(st.order.paymentStatus).toBe("refunded");
    expect(st.audits.some((x) => x.action === "payment.gateway_refund_resolved" && x.actorUserId === s.ownerId)).toBe(true);
  });

  it("marked not refunded: released, nothing recorded", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    const a = await unknownRefund(s, o, "timeout");
    await resolveGatewayRefundAttempt({ tenantId: s.tenantId, userId: s.ownerId }, a.id, "not_refunded");
    const st = await read(s, o.orderId);
    expect(st.attempts[0]).toMatchObject({ status: "released", resolvedByUserId: s.ownerId });
    expect(st.refunds).toHaveLength(0);
    expect(st.audits.some((x) => x.action === "payment.gateway_refund_resolved")).toBe(true);
  });

  it("refuses to resolve an attempt that is not unknown", async () => {
    const s = await seedGatewayTenant();
    const o = await paidOrder(s);
    const a = await unknownRefund(s, o, "timeout");
    await resolveGatewayRefundAttempt({ tenantId: s.tenantId, userId: s.ownerId }, a.id, "not_refunded");
    await expect(resolveGatewayRefundAttempt({ tenantId: s.tenantId, userId: s.ownerId }, a.id, "refunded")).rejects.toThrow();
  });
});
