import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { placeOrder } from "@/server/ordering/service";
import { paymentAttempts, paymentGatewayEvents } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { runPaymentsWorker } from "./worker";
import { sweepExpiredOnlinePayments } from "./expiry";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, paymobCallback } from "./test-support";

/**
 * #49 review: no order is marked paid from callback data alone. Every callback
 * that would mark an order paid is confirmed with Paymob's transaction inquiry,
 * and the inquiry's amount, currency, success and live flags decide.
 */

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;
const HOUR = 3600_000;

async function awaiting(s: Seed) {
  const p = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card",
  });
  await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
  return { orderId: p.orderId, attempt };
}

const cb = (s: Seed, a: { gatewayOrderId: string | null; amountMinor: number }, over: Partial<Parameters<typeof paymobCallback>[0]> = {}) =>
  paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: a.gatewayOrderId!, amountMinor: a.amountMinor, ...over });

async function read(s: Seed, orderId: string) {
  return withTenant(s.tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    tenders: await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)),
    events: await tx.select().from(paymentGatewayEvents).where(eq(paymentGatewayEvents.orderId, orderId)),
  }));
}

const inquiries = (s: Seed) => s.paymob.sent.filter((r) => r.method === "GET" && r.url.includes("/api/acceptance/transactions/"));

describe("a success callback is confirmed with Paymob before anything is paid", () => {
  it("asks Paymob about that transaction id, then marks the order paid", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await awaiting(s);
    const call = cb(s, attempt, { txnId: 555000111 });
    expect((await ingestGatewayWebhook("paymob", call)).outcome).toBe("applied");
    expect(inquiries(s).map((r) => r.url)).toEqual(["https://accept.paymob.com/api/acceptance/transactions/555000111"]);
    expect((await read(s, orderId)).order.paymentStatus).toBe("paid");
  });

  it("a callback rebuilt with is_live: true is not paid when Paymob says the transaction is not live", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const { orderId, attempt } = await awaiting(s);
    s.paymob.inquiryOverride = { is_live: false };
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt, { isLive: true }))).outcome).toBe("flagged:test_payment_on_live");
    expect((await read(s, orderId)).order.paymentStatus).toBe("unpaid");
  });

  it("uses Paymob's amount and currency, not the callback's", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await awaiting(s);
    s.paymob.inquiryOverride = { amount_cents: 100 };
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("flagged:amount_mismatch");
    s.paymob.inquiryOverride = { currency: "USD" };
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("flagged:amount_mismatch");
    expect((await read(s, orderId)).tenders).toHaveLength(0);
  });

  it("is not paid when Paymob says the transaction failed, does not exist, or belongs to another order", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await awaiting(s);
    s.paymob.inquiryOverride = { success: false };
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("flagged:verification_failed");
    s.paymob.inquiryOverride = { order: { id: 1 } };
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("flagged:verification_failed");
    s.paymob.inquiryOverride = {};
    s.paymob.inquiry = "not_found";
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("flagged:verification_failed");
    expect((await read(s, orderId)).order.paymentStatus).toBe("unpaid");
  });

  it("a declined callback needs no inquiry", async () => {
    const s = await seedGatewayTenant();
    const { attempt } = await awaiting(s);
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt, { success: false }))).outcome).toBe("failed_attempt");
    expect(inquiries(s)).toHaveLength(0);
  });
});

describe("when Paymob cannot be reached to confirm", () => {
  it("the payment stays pending, the order does not expire, and the payments worker confirms it later", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await awaiting(s);
    s.paymob.inquiry = "timeout";
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt))).outcome).toBe("unverified");
    let st = await read(s, orderId);
    expect(st.order.paymentStatus).toBe("unpaid");
    expect(st.events[0]).toMatchObject({ outcome: "unverified" });

    // Long past the deadline and every grace: a payment we could not yet confirm still holds the order.
    expect((await sweepExpiredOnlinePayments(new Date(Date.now() + 5 * HOUR))).expired).toBe(0);

    // Still down: the worker counts the try and leaves it pending.
    await runPaymentsWorker();
    st = await read(s, orderId);
    expect(st.events[0]).toMatchObject({ outcome: "unverified", verificationAttempts: 1 });

    s.paymob.inquiry = "ok";
    await runPaymentsWorker();
    st = await read(s, orderId);
    expect(st.order.paymentStatus).toBe("paid");
    expect(st.tenders).toHaveLength(1);
    expect(st.events[0].outcome).toBe("applied");
  });

  it("the worker flags it from Paymob's answer like the webhook would", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const { orderId, attempt } = await awaiting(s);
    s.paymob.inquiry = "timeout";
    await ingestGatewayWebhook("paymob", cb(s, attempt));
    s.paymob.inquiry = "ok";
    s.paymob.inquiryOverride = { is_live: false };
    await runPaymentsWorker();
    const st = await read(s, orderId);
    expect(st.order.paymentStatus).toBe("unpaid");
    expect(st.events[0].outcome).toBe("flagged:test_payment_on_live");
  });
});
