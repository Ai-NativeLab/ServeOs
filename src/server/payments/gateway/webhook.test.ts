import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { orderPayments } from "@/server/pos/tender-schema";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { reconcileMissingReceipts } from "@/server/fiscal/finalize";
import { etaTenantConfig, etaSubmissions } from "@/server/fiscal/schema";
import { paymentAttempts, paymentGatewayEvents } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook, INVALID_EVENTS_PER_HOUR } from "./webhook";
import { setGatewayTransportForTests } from "./registry";
import { connectGateway } from "./config";
import { activateFiscal } from "@/server/pos/test-helpers";
import { seedGatewayTenant, paymobCallback, TEST_KEYS } from "./test-support";

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

async function orderAwaitingPayment(s: Seed, method: "card" | "wallet" = "card") {
  const placed = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: method,
  });
  await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, placed.orderId)));
  return { orderId: placed.orderId, attempt };
}

const cb = (s: Seed, attempt: { gatewayOrderId: string | null; amountMinor: number }, over: Partial<Parameters<typeof paymobCallback>[0]> = {}) =>
  paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor, ...over });

async function state(s: Seed, orderId: string) {
  return withTenant(s.tenantId, async (tx) => ({
    order: (await tx.select().from(orders).where(eq(orders.id, orderId)))[0],
    tenders: await tx.select().from(orderPayments).where(eq(orderPayments.orderId, orderId)),
    events: await tx.select().from(paymentGatewayEvents),
    audits: await tx.select().from(auditEvents),
    alerts: await tx.select().from(notifications),
  }));
}

describe("gateway webhook — the paid path", () => {
  it("a verified success marks the order paid and writes exactly one captured tender with the processor txn id", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await orderAwaitingPayment(s);
    const call = cb(s, attempt, { txnId: 192036465 });

    expect(await ingestGatewayWebhook("paymob", call)).toEqual({ http: 200, outcome: "applied", orderId });

    const st = await state(s, orderId);
    expect(st.order.paymentStatus).toBe("paid");
    expect(st.order.status).toBe("pending"); // the store still accepts it as any other order
    expect(st.tenders).toHaveLength(1);
    expect(st.tenders[0]).toMatchObject({
      method: "card", amount: st.order.total, takenByUserId: null, gatewayProvider: "paymob", processorTxnId: "192036465", status: "captured",
    });
    expect(st.tenders[0].processorMeta).toMatchObject({ gatewayOrderId: attempt.gatewayOrderId, last4: "2346", sourceType: "card", isLive: false, merchantCommissionRaw: 150 });
    expect(st.events).toHaveLength(1);
    expect(st.events[0]).toMatchObject({ signatureValid: true, outcome: "applied", orderId, kind: "payment" });
    const [att] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)));
    expect(att).toMatchObject({ status: "succeeded", processorTxnId: "192036465" });
    expect(st.audits.some((a) => a.action === "payment.gateway_captured" && a.entityId === orderId)).toBe(true);
    expect(JSON.stringify(st.audits)).not.toContain(TEST_KEYS.hmacSecret);
  });

  it("a wallet payment is a wallet tender", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await orderAwaitingPayment(s, "wallet");
    await ingestGatewayWebhook("paymob", cb(s, attempt, { sourceType: "wallet" }));
    expect((await state(s, orderId)).tenders[0].method).toBe("wallet");
  });

  it("the same delivery twice — sequential and concurrent — writes one tender and one event", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await orderAwaitingPayment(s);
    const call = cb(s, attempt);
    const results = await Promise.all([ingestGatewayWebhook("paymob", call), ingestGatewayWebhook("paymob", call)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["applied", "duplicate"]);
    expect((await ingestGatewayWebhook("paymob", call)).outcome).toBe("duplicate");
    const st = await state(s, orderId);
    expect(st.tenders).toHaveLength(1);
    expect(st.events).toHaveLength(1);
  });

  it("is safe under out-of-order delivery: a decline after a success does not unpay; a success after a decline pays", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    await ingestGatewayWebhook("paymob", cb(s, a.attempt));
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { success: false }))).outcome).toBe("failed_attempt");
    expect((await state(s, a.orderId)).order.paymentStatus).toBe("paid");

    const b = await orderAwaitingPayment(s);
    await ingestGatewayWebhook("paymob", cb(s, b.attempt, { success: false }));
    expect((await state(s, b.orderId)).order.paymentStatus).toBe("unpaid");
    expect((await ingestGatewayWebhook("paymob", cb(s, b.attempt))).outcome).toBe("applied");
    expect((await state(s, b.orderId)).order.paymentStatus).toBe("paid");
  });

  it("a pending callback changes nothing", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await orderAwaitingPayment(s);
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt, { pending: true, success: false }))).outcome).toBe("ignored");
    expect((await state(s, orderId)).order.paymentStatus).toBe("unpaid");
  });

  it("refund / void re-sends of the parent and child transactions are stored, not applied", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await orderAwaitingPayment(s);
    const paid = cb(s, attempt);
    await ingestGatewayWebhook("paymob", paid);
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt, { txnId: paid.txnId, isRefunded: true }))).outcome).toBe("ignored");
    expect((await ingestGatewayWebhook("paymob", cb(s, attempt, { hasParent: true }))).outcome).toBe("ignored");
    const st = await state(s, orderId);
    expect(st.tenders).toHaveLength(1);
    expect(st.events).toHaveLength(3);
  });
});

describe("gateway webhook — recorded and flagged, never silently accepted", () => {
  it("wrong amount or currency: flagged, order not paid, owner alerted", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { amountMinor: a.attempt.amountMinor - 1 }))).outcome).toBe("flagged:amount_mismatch");
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { currency: "USD" }))).outcome).toBe("flagged:amount_mismatch");
    const st = await state(s, a.orderId);
    expect(st.order.paymentStatus).toBe("unpaid");
    expect(st.tenders).toHaveLength(0);
    expect(st.audits.filter((x) => x.action === "payment.gateway_flagged")).toHaveLength(2);
    expect(st.alerts.length).toBeGreaterThan(0);
  });

  it("payment for a cancelled order: flagged, order stays cancelled", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    await transitionStatus(s.tenantId, a.orderId, "cancelled", s.ownerId);
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt))).outcome).toBe("flagged:paid_after_cancel");
    const st = await state(s, a.orderId);
    expect(st.order).toMatchObject({ status: "cancelled", paymentStatus: "unpaid" });
    expect(st.tenders).toHaveLength(0);
  });

  it("a second successful transaction for a paid order: flagged duplicate_payment, one tender kept", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    await ingestGatewayWebhook("paymob", cb(s, a.attempt));
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt))).outcome).toBe("flagged:duplicate_payment");
    expect((await state(s, a.orderId)).tenders).toHaveLength(1);
  });

  it("a test payment on a live connection is not money", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const a = await orderAwaitingPayment(s);
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { isLive: false }))).outcome).toBe("flagged:test_payment_on_live");
    expect((await state(s, a.orderId)).order.paymentStatus).toBe("unpaid");
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { isLive: true }))).outcome).toBe("applied");
  });

  it("an authorization (not a capture) is not a payment", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    expect((await ingestGatewayWebhook("paymob", cb(s, a.attempt, { isAuth: true }))).outcome).toBe("flagged:authorized_not_captured");
  });

  it("a success for a gateway order we never created is flagged unknown_order", async () => {
    const s = await seedGatewayTenant();
    expect((await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "123", amountMinor: 100 }))).outcome).toBe("flagged:unknown_order");
  });
});

describe("gateway webhook — authenticity and tenant resolution", () => {
  it("a bad signature is 401, stored as evidence, never acted on", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    const forged = cb(s, a.attempt, { hmacSecret: "attacker-guess" });
    expect(await ingestGatewayWebhook("paymob", forged)).toEqual({ http: 401, outcome: "bad_signature" });
    const st = await state(s, a.orderId);
    expect(st.order.paymentStatus).toBe("unpaid");
    expect(st.events).toHaveLength(1);
    expect(st.events[0]).toMatchObject({ signatureValid: false, kind: "invalid" });
  });

  it("caps stored invalid events per tenant per hour", async () => {
    const s = await seedGatewayTenant();
    const a = await orderAwaitingPayment(s);
    for (let i = 0; i < INVALID_EVENTS_PER_HOUR + 5; i++) {
      await ingestGatewayWebhook("paymob", cb(s, a.attempt, { hmacSecret: `x${i}`, txnId: i + 1 }));
    }
    expect((await state(s, a.orderId)).events).toHaveLength(INVALID_EVENTS_PER_HOUR);
  });

  it("another merchant's valid signature cannot pay this tenant's order (the claimed account picks the secret)", async () => {
    const victim = await seedGatewayTenant();
    const v = await orderAwaitingPayment(victim);
    // The attacker owns a real connected account and signs with ITS secret,
    // but claims the victim's account id to route the callback there.
    const attacker = await seedGatewayTenant();
    await connectGateway({ tenantId: attacker.tenantId, userId: attacker.ownerId }, {
      provider: "paymob", mode: "test", ...TEST_KEYS, hmacSecret: "ATTACKERSECRET", cardIntegrationId: "1",
    }).catch(() => undefined);
    const forged = paymobCallback({ profileId: victim.paymob.profileId, gatewayOrderId: v.attempt.gatewayOrderId!, amountMinor: v.attempt.amountMinor, hmacSecret: "ATTACKERSECRET" });
    expect((await ingestGatewayWebhook("paymob", forged)).http).toBe(401);
    expect((await state(victim, v.orderId)).order.paymentStatus).toBe("unpaid");
  });

  it("an order id belonging to another tenant does not resolve inside this tenant", async () => {
    const a = await seedGatewayTenant();
    const b = await seedGatewayTenant();
    const bo = await orderAwaitingPayment(b);
    // Signed correctly for tenant A, naming tenant B's gateway order id.
    const call = paymobCallback({ profileId: a.paymob.profileId, gatewayOrderId: bo.attempt.gatewayOrderId!, amountMinor: bo.attempt.amountMinor });
    expect((await ingestGatewayWebhook("paymob", call)).outcome).toBe("flagged:unknown_order");
    expect((await state(b, bo.orderId)).order.paymentStatus).toBe("unpaid");
  });

  it("unknown accounts are ignored without storing anything; garbage is 400 before any lookup", async () => {
    const s = await seedGatewayTenant();
    expect(await ingestGatewayWebhook("paymob", paymobCallback({ profileId: "1", gatewayOrderId: "1", amountMinor: 1 }))).toEqual({ http: 200, outcome: "ignored" });
    for (const body of ["", "x", "{}", JSON.stringify({ type: "TRANSACTION", obj: {} })]) {
      expect((await ingestGatewayWebhook("paymob", { body, query: new URLSearchParams({ hmac: "a".repeat(128) }) })).http).toBe(400);
    }
    const good = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "1", amountMinor: 1 });
    expect((await ingestGatewayWebhook("paymob", { body: good.body, query: new URLSearchParams({ hmac: "zz" }) })).http).toBe(400);
    expect((await ingestGatewayWebhook("paymob", { body: "x".repeat(70_000), query: good.query })).http).toBe(400);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(paymentGatewayEvents))).toEqual([]);
  });
});

describe("paid online order → fiscal, the same way as any paid web order", () => {
  it("is adopted by the fiscal sweep once paid, and never while unpaid", async () => {
    const s = await seedGatewayTenant();
    await activateFiscal(s.tenantId, "active");
    const paid = await orderAwaitingPayment(s);
    const unpaid = await orderAwaitingPayment(s);
    await ingestGatewayWebhook("paymob", cb(s, paid.attempt));
    // Age both orders past the sweep's in-flight guard, and the activation before them.
    await withTenant(s.tenantId, async (tx) => {
      await tx.update(etaTenantConfig).set({ createdAt: new Date(Date.now() - 2 * 3600_000) });
      await tx.update(orders).set({ placedAt: new Date(Date.now() - 30 * 60_000) });
    });
    await reconcileMissingReceipts({ tenantId: s.tenantId }, { olderThanMs: 60_000 });
    const subs = await withTenant(s.tenantId, (tx) => tx.select().from(etaSubmissions));
    expect(subs.map((r) => r.orderId)).toContain(paid.orderId);
    expect(subs.map((r) => r.orderId)).not.toContain(unpaid.orderId);
  });
});
