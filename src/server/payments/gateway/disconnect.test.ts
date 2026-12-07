import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { notifications } from "@/server/notifications/schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder } from "@/server/ordering/service";
import { paymentAttempts, paymentGatewayEvents } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { connectGateway, disconnectGateway, resolveGatewayTenant } from "./config";
import { runPaymentsWorker } from "./worker";
import { sweepExpiredOnlinePayments } from "./expiry";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, paymobCallback, TEST_KEYS } from "./test-support";

/** #49 review: a payment already in progress when the owner disconnects is not silently dropped. */

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

async function inProgress(s: Seed) {
  const p = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card",
  });
  await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "mona@example.com" });
  const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
  return { orderId: p.orderId, attempt };
}

const reconnect = (s: Seed) => connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, {
  provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "4097558", walletIntegrationId: "5000001",
});

describe("callbacks after a disconnect", () => {
  it("a success callback for a payment in progress is stored, alerted, holds the order, and applies once reconnected", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await inProgress(s);
    await disconnectGateway({ tenantId: s.tenantId, userId: s.ownerId });
    expect(await resolveGatewayTenant("paymob", s.paymob.profileId)).toBeNull();

    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor }));
    expect(r).toMatchObject({ http: 200, outcome: "unverified", orderId });
    const events = await withTenant(s.tenantId, (tx) => tx.select().from(paymentGatewayEvents).where(eq(paymentGatewayEvents.orderId, orderId)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "after_disconnect", signatureValid: false, outcome: "unverified" });
    const alerts = await withTenant(s.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, orderId)));
    expect(alerts.some((n) => /disconnect/i.test(n.body))).toBe(true);
    const audits = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "payment.gateway_callback_after_disconnect")));
    expect(audits).toHaveLength(1);

    // Not paid (nothing could verify it), and not expired either.
    expect((await sweepExpiredOnlinePayments(new Date(Date.now() + 5 * 3600_000))).expired).toBe(0);
    const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, orderId)));
    expect(o).toMatchObject({ status: "pending", paymentStatus: "unpaid" });

    // The owner reconnects the same account: the worker verifies it (signature + inquiry) and applies it.
    await reconnect(s);
    await runPaymentsWorker();
    const [paid] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, orderId)));
    expect(paid.paymentStatus).toBe("paid");
  });

  it("a callback after a disconnect for no payment in progress stores nothing", async () => {
    const s = await seedGatewayTenant();
    await disconnectGateway({ tenantId: s.tenantId, userId: s.ownerId });
    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "987654", amountMinor: 100 }));
    expect(r).toMatchObject({ http: 200, outcome: "ignored" });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(paymentGatewayEvents))).toHaveLength(0);
  });

  it("the same delivery twice alerts once", async () => {
    const s = await seedGatewayTenant();
    const { orderId, attempt } = await inProgress(s);
    await disconnectGateway({ tenantId: s.tenantId, userId: s.ownerId });
    const call = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: attempt.gatewayOrderId!, amountMinor: attempt.amountMinor });
    await ingestGatewayWebhook("paymob", call);
    await ingestGatewayWebhook("paymob", call);
    const alerts = await withTenant(s.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, orderId)));
    expect(alerts).toHaveLength(1);
  });

  it("a disconnected account can be connected by another store", async () => {
    const a = await seedGatewayTenant();
    await disconnectGateway({ tenantId: a.tenantId, userId: a.ownerId });
    const b = await seedGatewayTenant({ connect: false });
    b.paymob.profileId = a.paymob.profileId;
    await connectGateway({ tenantId: b.tenantId, userId: b.ownerId }, { provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "1" });
    expect(await resolveGatewayTenant("paymob", a.paymob.profileId)).toBe(b.tenantId);
  });
});
