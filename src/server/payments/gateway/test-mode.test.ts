import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { placeOrder } from "@/server/ordering/service";
import { PaymentMethodNotEnabledError } from "@/server/payments/offline";
import { paymentAttempts, paymentGatewayConfigs } from "./schema";
import { getCheckoutGatewayMethods } from "./config";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook } from "./webhook";
import { setGatewayTransportForTests } from "./registry";
import { mintPreviewToken, verifyPreviewToken, PREVIEW_TTL_MS } from "./preview";
import { seedGatewayTenant, paymobCallback } from "./test-support";

/** #49 review: a store in TEST mode is not a free-goods hole. */

afterEach(() => setGatewayTransportForTests(null));

type Seed = Awaited<ReturnType<typeof seedGatewayTenant>>;

const place = (s: Seed, gatewayPreview?: boolean) => placeOrder(s.tenantId, {
  branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
  lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "card", gatewayPreview,
});

async function attemptOf(s: Seed, orderId: string) {
  const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, orderId)));
  return a;
}

describe("a store in test mode", () => {
  it("offers no card or wallet to shoppers and refuses a card order from them", async () => {
    const s = await seedGatewayTenant({ mode: "test" });
    expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual([]);
    await expect(place(s)).rejects.toBeInstanceOf(PaymentMethodNotEnabledError);
  });

  it("lets an owner preview pay with test money, and only that preview's attempt accepts a not-live payment", async () => {
    const s = await seedGatewayTenant({ mode: "test" });
    expect(await getCheckoutGatewayMethods(s.tenantId, { preview: true })).toEqual(["card", "wallet"]);
    const p = await place(s, true);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "owner@example.com", preview: true });
    const a = await attemptOf(s, p.orderId);
    expect(a.mode).toBe("test");
    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: a.gatewayOrderId!, amountMinor: a.amountMinor, isLive: false }));
    expect(r.outcome).toBe("applied");
  });

  it("refuses a shopper's retry on an order placed while live, once the store switched to test", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await place(s);
    await withTenant(s.tenantId, (tx) => tx.update(paymentGatewayConfigs).set({ mode: "test" }));
    await expect(startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" })).rejects.toMatchObject({ reason: "test_mode" });
  });

  it("never marks paid a not-live payment for an attempt created while live, even after switching to test", async () => {
    const s = await seedGatewayTenant({ mode: "live" });
    const p = await place(s);
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const a = await attemptOf(s, p.orderId);
    expect(a.mode).toBe("live");
    await withTenant(s.tenantId, (tx) => tx.update(paymentGatewayConfigs).set({ mode: "test" }));
    const r = await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: a.gatewayOrderId!, amountMinor: a.amountMinor, isLive: false }));
    expect(r.outcome).toBe("flagged:test_payment_on_live");
    const [o] = await withTenant(s.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, p.orderId)));
    expect(o.paymentStatus).toBe("unpaid");
  });
});

describe("owner preview tokens", () => {
  it("verify only for the tenant they were minted for, and only until they expire", () => {
    const now = new Date();
    const t = mintPreviewToken("11111111-1111-1111-1111-111111111111", "u-1", now);
    expect(verifyPreviewToken(t, "11111111-1111-1111-1111-111111111111", now)).toBe(true);
    expect(verifyPreviewToken(t, "22222222-2222-2222-2222-222222222222", now)).toBe(false);
    expect(verifyPreviewToken(t, "11111111-1111-1111-1111-111111111111", new Date(now.getTime() + PREVIEW_TTL_MS + 1000))).toBe(false);
    expect(verifyPreviewToken(t.slice(0, -2) + (t.endsWith("A") ? "BB" : "AA"), "11111111-1111-1111-1111-111111111111", now)).toBe(false);
    expect(verifyPreviewToken("garbage", "11111111-1111-1111-1111-111111111111", now)).toBe(false);
    expect(verifyPreviewToken(undefined, "11111111-1111-1111-1111-111111111111", now)).toBe(false);
  });
});
