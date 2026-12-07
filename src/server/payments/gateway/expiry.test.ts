import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { products } from "@/server/catalog/schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, expireUnpaidOnlineOrder } from "@/server/ordering/service";
import { OutOfStockError } from "@/server/ordering/errors";
import { paymentAttempts } from "./schema";
import { startOrderPayment, paymentInFlight, IN_FLIGHT_MS } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { expireIfOverdue, sweepExpiredOnlinePayments } from "./expiry";
import { setGatewayTransportForTests } from "./registry";
import { PAYMENT_GRACE_MS } from "./timing";
import { seedGatewayTenant, paymobCallback } from "./test-support";
import { POST as payRoute } from "@/app/api/orders/[token]/pay/route";
import { GET as statusRoute } from "@/app/api/orders/[token]/status/route";

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;
const MIN = 60_000;
/** Past the 30-minute window AND the grace after the gateway window an attempt started now was given. */
const AFTER_GRACE = 31 * MIN + PAYMENT_GRACE_MS;

/** A retail store with ONE tracked unit in stock, so holding and releasing it is observable. */
async function seedOneInStock() {
  const s = await seedGatewayTenant();
  await withTenant(s.tenantId, (tx) => tx.update(products).set({ trackStock: true, stockQuantity: 1 }).where(eq(products.id, s.productId)));
  return s;
}

const order = (s: Seed, method: "card" | "cash" = "card", now?: Date) => placeOrder(s.tenantId, {
  branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
  lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: method, now,
});

async function read(s: Seed, id: string) {
  const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, id)));
  return o;
}

describe("unpaid online orders expire", () => {
  it("cancels an overdue unpaid order with payment_expired, expires its attempts, audits it", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });

    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + 29 * MIN))).toBe(false);
    // #49 review: past the deadline but within the grace after the gateway window — not yet.
    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + 31 * MIN))).toBe(false);
    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + AFTER_GRACE))).toBe(true);
    expect(await read(s, p.orderId)).toMatchObject({ status: "cancelled", cancelReason: "payment_expired", paymentStatus: "unpaid" });
    const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts));
    expect(a.status).toBe("expired");
    const audits = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "order.payment_expired")));
    expect(audits).toHaveLength(1);
    // Idempotent.
    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + AFTER_GRACE))).toBe(false);
  });

  it("never expires a paid order, a cash order, or one the store already moved", async () => {
    const s = await seedGatewayTenant();
    const paid = await order(s);
    await startOrderPayment(s.tenantId, { orderId: paid.orderId, payerEmail: "a@example.com" });
    const [att] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, paid.orderId)));
    await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: att.gatewayOrderId!, amountMinor: att.amountMinor }));
    const cash = await order(s, "cash");
    const later = new Date(Date.now() + 120 * MIN);
    expect(await expireUnpaidOnlineOrder(s.tenantId, paid.orderId, later)).toBe(false);
    expect(await expireUnpaidOnlineOrder(s.tenantId, cash.orderId, later)).toBe(false);
    expect((await read(s, paid.orderId)).status).toBe("pending");
    expect((await read(s, cash.orderId)).status).toBe("pending");
  });

  it("holds stock while waiting, and releases it on expiry — the payments worker triggers the release", async () => {
    const s = await seedOneInStock();
    const held = await order(s);
    // The only unit is held: another shopper is refused while the first is paying.
    await expect(order(s, "cash")).rejects.toBeInstanceOf(OutOfStockError);
    // After the window, the worker's sweep releases the abandoned hold (#49 review:
    // no longer another shopper's checkout), and the next order succeeds.
    const later = new Date(Date.now() + 31 * MIN);
    await sweepExpiredOnlinePayments(later);
    await expect(order(s, "cash", later)).resolves.toBeDefined();
    expect((await read(s, held.orderId)).cancelReason).toBe("payment_expired");
  });

  it("a payment arriving after expiry is flagged, not applied", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const [att] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts));
    await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + AFTER_GRACE));
    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: att.gatewayOrderId!, amountMinor: att.amountMinor }));
    expect(r.outcome).toBe("flagged:paid_after_cancel");
    expect((await read(s, p.orderId)).paymentStatus).toBe("unpaid");
  });

  it("the cross-store sweep and the on-read check both expire", async () => {
    const s = await seedGatewayTenant();
    const a = await order(s);
    const b = await order(s);
    expect((await sweepExpiredOnlinePayments(new Date(Date.now() + 31 * MIN))).expired).toBe(2);
    const c = await order(s);
    expect(await expireIfOverdue(s.tenantId, await read(s, c.orderId), new Date(Date.now() + 31 * MIN))).toBe(true);
    for (const id of [a.orderId, b.orderId, c.orderId]) expect((await read(s, id)).cancelReason).toBe("payment_expired");
  });
});

describe("retry payment on the same order", () => {
  const req = (token: string, slug: string) => new NextRequest(`http://localhost/api/orders/${token}/pay?slug=${slug}`, { method: "POST" });

  it("Pay now creates a new attempt for the same order and returns a Paymob checkout URL", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    // #49 review: while that attempt is open, Pay now returns it (see checkout.test.ts); after a decline it opens a new one.
    await withTenant(s.tenantId, (tx) => tx.update(paymentAttempts).set({ status: "failed" }).where(eq(paymentAttempts.orderId, p.orderId)));
    const res = await payRoute(req(p.statusToken, s.slug), { params: Promise.resolve({ token: p.statusToken }) });
    expect(res.status).toBe(200);
    expect((await res.json()).checkoutUrl).toMatch(/^https:\/\/eg\.checkout\.paymob\.com\//);
    const attempts = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
    expect(attempts).toHaveLength(2);
    expect(attempts.every((a) => a.amount === attempts[0].amount)).toBe(true);
  });

  it("is refused once the order is paid or expired, with a reason the shopper can read", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(Date.now() + AFTER_GRACE));
    const res = await payRoute(req(p.statusToken, s.slug), { params: Promise.resolve({ token: p.statusToken }) });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "payment_not_startable" });
  });

  it("an unknown token is 404", async () => {
    const s = await seedGatewayTenant();
    const res = await payRoute(req("nope", s.slug), { params: Promise.resolve({ token: "nope" }) });
    expect(res.status).toBe(404);
  });

  it("the status poll reports the online state, says 'in flight' right after the redirect, and expires on read", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const get = async () => (await statusRoute(new NextRequest(`http://localhost/api/orders/${p.statusToken}/status?slug=${s.slug}`), { params: Promise.resolve({ token: p.statusToken }) })).json();
    expect(await get()).toMatchObject({ onlinePayment: "awaiting", paymentInFlight: true });
    expect(await paymentInFlight(s.tenantId, p.orderId, new Date(Date.now() + IN_FLIGHT_MS + 1000))).toBe(false);
    // #49 review: expired on read only once the attempt's gateway window AND the grace after it are over.
    await withTenant(s.tenantId, async (tx) => {
      await tx.update(orders).set({ paymentDueAt: new Date(Date.now() - 1000) }).where(eq(orders.id, p.orderId));
      await tx.update(paymentAttempts).set({ expiresAt: new Date(Date.now() - PAYMENT_GRACE_MS - 1000) }).where(eq(paymentAttempts.orderId, p.orderId));
    });
    expect(await get()).toMatchObject({ status: "cancelled", onlinePayment: "expired" });
  });
});

describe("expiry waits out a payment that may still be landing (#49 review)", () => {
  const status = async (s: Seed, token: string) =>
    (await statusRoute(new NextRequest(`http://localhost/api/orders/${token}/status?slug=${s.slug}`), { params: Promise.resolve({ token }) })).json();

  it("the gateway window sent to Paymob ends strictly before the order's deadline", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const o = await read(s, p.orderId);
    const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
    expect(a.expiresAt).not.toBeNull();
    expect(a.expiresAt!.getTime()).toBeLessThan(o.paymentDueAt!.getTime());
    const sent = s.paymob.sent.find((r) => r.url.endsWith("/v1/intention/"))!.body as { expiration: number };
    expect(Date.now() + sent.expiration * 1000).toBeLessThan(o.paymentDueAt!.getTime());
  });

  it("refuses to start a payment when too little time is left to pay before the deadline", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentDueAt: new Date(Date.now() + 30_000) }).where(eq(orders.id, p.orderId)));
    await expect(startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" })).rejects.toMatchObject({ reason: "expired" });
    expect(s.paymob.sent.filter((r) => r.url.endsWith("/v1/intention/"))).toHaveLength(0);
  });

  it("pays near the deadline, page loads before the webhook: the order is not expired, and the payment applies", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    // The shopper paid in the last seconds of the gateway window; the deadline has just passed.
    await withTenant(s.tenantId, async (tx) => {
      await tx.update(orders).set({ paymentDueAt: new Date(Date.now() - MIN) }).where(eq(orders.id, p.orderId));
      await tx.update(paymentAttempts).set({ expiresAt: new Date(Date.now() - 3 * MIN) }).where(eq(paymentAttempts.orderId, p.orderId));
    });
    // The page and its poll load before the webhook arrives.
    expect(await status(s, p.statusToken)).toMatchObject({ status: "pending", onlinePayment: "awaiting" });
    expect(await expireIfOverdue(s.tenantId, await read(s, p.orderId))).toBe(false);
    expect((await sweepExpiredOnlinePayments()).expired).toBe(0);
    const [att] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: att.gatewayOrderId!, amountMinor: att.amountMinor }));
    expect(r.outcome).toBe("applied");
    expect(await read(s, p.orderId)).toMatchObject({ status: "pending", paymentStatus: "paid" });
  });

  it("expires once the grace period after the gateway window has passed", async () => {
    const s = await seedGatewayTenant();
    const p = await order(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
    const graceEnd = a.expiresAt!.getTime() + PAYMENT_GRACE_MS;
    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(graceEnd - 1000))).toBe(false);
    expect(await expireUnpaidOnlineOrder(s.tenantId, p.orderId, new Date(graceEnd + 1000))).toBe(true);
  });

  it("another shopper's checkout no longer expires anything; the payments worker does", async () => {
    const s = await seedOneInStock();
    const held = await order(s);
    const later = new Date(Date.now() + 31 * MIN);
    // No attempt was ever started, so the order is overdue at `later` — but placing an order is not the place to expire it.
    await expect(order(s, "cash", later)).rejects.toBeInstanceOf(OutOfStockError);
    expect((await read(s, held.orderId)).status).toBe("pending");
    expect((await sweepExpiredOnlinePayments(later)).expired).toBe(1);
    await expect(order(s, "cash", later)).resolves.toBeDefined();
  });
});
