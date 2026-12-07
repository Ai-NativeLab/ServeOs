import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { buildTenantUrl } from "@/lib/urls";
import { orders } from "@/server/ordering/schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, transitionStatus, markPaid } from "@/server/ordering/service";
import { AwaitingOnlinePaymentError } from "@/server/ordering/errors";
import { PaymentMethodNotEnabledError } from "@/server/payments/offline";
import { paymentAttempts } from "./schema";
import { startOrderPayment, PayerEmailRequiredError, MAX_PAYMENT_ATTEMPTS } from "./checkout";
import { GatewayPaymentStartError, PaymentNotStartableError } from "./errors";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, TEST_KEYS } from "./test-support";

afterEach(() => setGatewayTransportForTests(null));

const lines = (productId: string, quantity = 1) => [{ productId, quantity, selectedOptionIds: [] }];

async function placeCardOrder(s: Awaited<ReturnType<typeof seedGatewayTenant>>, method: "card" | "wallet" = "card", now?: Date) {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
    lines: lines(s.productId, 2), paymentMethod: method, now,
  });
}

/** What a declined callback does to the open attempt (webhook.ts): it is no longer payable. */
async function declineOpenAttempts(tenantId: string, orderId: string) {
  await withTenant(tenantId, (tx) => tx.update(paymentAttempts).set({ status: "failed" }).where(eq(paymentAttempts.orderId, orderId)));
}

async function readOrder(tenantId: string, id: string) {
  const [o] = await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, id)));
  return o;
}

describe("placeOrder with an online method", () => {
  it("creates an unpaid order with a payment deadline from the tenant's window", async () => {
    const s = await seedGatewayTenant();
    const before = Date.now();
    const placed = await placeCardOrder(s);
    const o = await readOrder(s.tenantId, placed.orderId);
    expect(o).toMatchObject({ status: "pending", paymentStatus: "unpaid", paymentMethod: "card", paymentProofPath: null });
    const due = o.paymentDueAt!.getTime();
    expect(due).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1000);
    expect(due).toBeLessThanOrEqual(Date.now() + 30 * 60_000 + 1000);
  });

  it("refuses card/wallet when the store has no gateway, or not that method", async () => {
    const none = await seedGatewayTenant({ connect: false });
    await expect(placeCardOrder(none)).rejects.toBeInstanceOf(PaymentMethodNotEnabledError);
    const cardOnly = await seedGatewayTenant({ wallet: false });
    await expect(placeCardOrder(cardOnly, "wallet")).rejects.toBeInstanceOf(PaymentMethodNotEnabledError);
    await expect(placeCardOrder(cardOnly, "card")).resolves.toBeDefined();
  });

  it("refuses an online method from the till or WhatsApp", async () => {
    const s = await seedGatewayTenant();
    await expect(placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "C", customerPhone: "01012345678",
      lines: lines(s.productId), paymentMethod: "card", channel: "whatsapp",
    })).rejects.toBeInstanceOf(PaymentMethodNotEnabledError);
  });

  it("keeps an unpaid online order out of the kitchen and away from manual mark-paid; cancel stays open", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    await expect(transitionStatus(s.tenantId, placed.orderId, "confirmed", s.ownerId)).rejects.toBeInstanceOf(AwaitingOnlinePaymentError);
    await expect(markPaid(s.tenantId, placed.orderId, s.ownerId)).rejects.toBeInstanceOf(AwaitingOnlinePaymentError);
    await expect(transitionStatus(s.tenantId, placed.orderId, "cancelled", s.ownerId)).resolves.toMatchObject({ status: "cancelled" });
  });
});

describe("startOrderPayment", () => {
  it("sends Paymob the order's STORED total in minor units, our return and webhook URLs, and returns the checkout URL", async () => {
    const s = await seedGatewayTenant({ price: "61.15" });
    const placed = await placeCardOrder(s);
    const o = await readOrder(s.tenantId, placed.orderId);

    const res = await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });

    const intention = s.paymob.sent.find((r) => r.url.endsWith("/v1/intention/"))!;
    const body = intention.body as Record<string, unknown>;
    const expectedMinor = Math.round(Number(o.total) * 100);
    expect(body.amount).toBe(expectedMinor);
    expect(body.currency).toBe("EGP");
    expect(body.payment_methods).toEqual([4097558]);
    expect(body.billing_data).toEqual({ first_name: "Mona", last_name: "Ali", email: "mona@example.com", phone_number: o.customerPhone });
    // Built from the tenant's own storefront host and the order's token — no request input.
    expect(body.redirection_url).toBe(buildTenantUrl(s.slug, `/order/${o.statusToken}`));
    expect(String(body.notification_url)).toMatch(/\/api\/payments\/webhook\/paymob$/);
    expect(intention.headers.Authorization).toBe(`Token ${TEST_KEYS.secretKey}`);
    expect(res.checkoutUrl).toMatch(/^https:\/\/eg\.checkout\.paymob\.com\/\?publicKey=egy_pk_test_PUBLICVALUE&clientSecret=/);

    const [attempt] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts));
    expect(attempt).toMatchObject({ orderId: placed.orderId, amount: o.total, amountMinor: expectedMinor, currency: "EGP", method: "card", status: "created", payerEmail: "mona@example.com" });
    expect(attempt.gatewayOrderId).toBe(s.paymob.lastGatewayOrderId());

    const audits = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "payment.gateway_started")));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(TEST_KEYS.secretKey);
  });

  it("requires a payer email, and a retry reuses the one given before", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    await expect(startOrderPayment(s.tenantId, { orderId: placed.orderId })).rejects.toBeInstanceOf(PayerEmailRequiredError);
    await expect(startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "not-an-email" })).rejects.toBeInstanceOf(PayerEmailRequiredError);
    await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "a@example.com" });
    // #49 review: an open attempt is reused, so the retry follows a declined payment.
    await declineOpenAttempts(s.tenantId, placed.orderId);
    await startOrderPayment(s.tenantId, { orderId: placed.orderId });
    const attempts = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts));
    expect(attempts.map((a) => a.payerEmail)).toEqual(["a@example.com", "a@example.com"]);
    expect(new Set(attempts.map((a) => a.gatewayOrderId)).size).toBe(2);
  });

  it("records a failed start, leaves the order unpaid, and lets the shopper retry", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    s.paymob.intention = "timeout";
    const err = await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "a@example.com" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayPaymentStartError);
    expect((err as GatewayPaymentStartError).outcome).toBe("unknown");
    expect((await readOrder(s.tenantId, placed.orderId)).paymentStatus).toBe("unpaid");
    const [failed] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts));
    expect(failed.status).toBe("start_failed");

    s.paymob.intention = "ok";
    await expect(startOrderPayment(s.tenantId, { orderId: placed.orderId })).resolves.toHaveProperty("checkoutUrl");
  });

  it("refuses once paid, cancelled, expired, or after the attempt cap", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    // #49 review: an open attempt is reused, so each retry follows a declined payment.
    for (let i = 0; i < MAX_PAYMENT_ATTEMPTS; i++) {
      await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "a@example.com" });
      await declineOpenAttempts(s.tenantId, placed.orderId);
    }
    await expect(startOrderPayment(s.tenantId, { orderId: placed.orderId })).rejects.toMatchObject({ reason: "too_many_attempts" });

    const p2 = await placeCardOrder(s);
    await expect(startOrderPayment(s.tenantId, { orderId: p2.orderId, payerEmail: "a@example.com", now: new Date(Date.now() + 31 * 60_000) }))
      .rejects.toMatchObject({ reason: "expired" });

    await transitionStatus(s.tenantId, p2.orderId, "cancelled", s.ownerId);
    await expect(startOrderPayment(s.tenantId, { orderId: p2.orderId, payerEmail: "a@example.com" })).rejects.toBeInstanceOf(PaymentNotStartableError);

    const p3 = await placeCardOrder(s);
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, p3.orderId)));
    await expect(startOrderPayment(s.tenantId, { orderId: p3.orderId, payerEmail: "a@example.com" })).rejects.toMatchObject({ reason: "paid" });
  });

  it("refuses a cash order", async () => {
    const s = await seedGatewayTenant();
    const cash = await placeOrder(s.tenantId, { branchId: s.branchId, fulfillmentType: "pickup", customerName: "C", customerPhone: "01012345678", lines: lines(s.productId) });
    await expect(startOrderPayment(s.tenantId, { orderId: cash.orderId, payerEmail: "a@example.com" })).rejects.toMatchObject({ reason: "not_gateway" });
  });
});

describe("two tabs, one payable session (#49 review)", () => {
  async function attempts(s: Awaited<ReturnType<typeof seedGatewayTenant>>, orderId: string) {
    return withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, orderId)));
  }
  const intentions = (s: Awaited<ReturnType<typeof seedGatewayTenant>>) => s.paymob.sent.filter((r) => r.url.endsWith("/v1/intention/"));

  it("a second start for the same order reuses the open attempt instead of creating another", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    const first = await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });
    const second = await startOrderPayment(s.tenantId, { orderId: placed.orderId });
    expect(second).toEqual(first);
    expect(intentions(s)).toHaveLength(1);
    expect(await attempts(s, placed.orderId)).toHaveLength(1);
  });

  it("a start while another tab's start is still talking to the gateway is told to wait, not given a second session", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    const o = await readOrder(s.tenantId, placed.orderId);
    await withTenant(s.tenantId, (tx) => tx.insert(paymentAttempts).values({
      tenantId: s.tenantId, orderId: placed.orderId, provider: "paymob", method: "card", mode: "live", amount: o.total, amountMinor: Math.round(Number(o.total) * 100),
      currency: s.tenant.currency, payerEmail: "mona@example.com", expiresAt: new Date(Date.now() + 20 * 60_000),
    }));
    await expect(startOrderPayment(s.tenantId, { orderId: placed.orderId })).rejects.toMatchObject({ reason: "starting" });
    expect(intentions(s)).toHaveLength(0);
  });

  it("after a declined payment, starting again opens a new session", async () => {
    const s = await seedGatewayTenant();
    const placed = await placeCardOrder(s);
    await startOrderPayment(s.tenantId, { orderId: placed.orderId, payerEmail: "mona@example.com" });
    await withTenant(s.tenantId, (tx) => tx.update(paymentAttempts).set({ status: "failed" }).where(eq(paymentAttempts.orderId, placed.orderId)));
    await startOrderPayment(s.tenantId, { orderId: placed.orderId });
    expect(intentions(s)).toHaveLength(2);
  });
});
