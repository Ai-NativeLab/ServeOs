import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { getSalesByPaymentMethod } from "@/server/analytics/service";
import { paymentAttempts } from "./schema";
import { startOrderPayment } from "./checkout";
import { ingestGatewayWebhook, WEBHOOK_LIMIT_PER_MINUTE, resetWebhookRateLimitForTests } from "./webhook";
import { connectGateway } from "./config";
import { GatewayAccountInUseError } from "./errors";
import { setGatewayTransportForTests } from "./registry";
import { seedGatewayTenant, paymobCallback, TEST_KEYS } from "./test-support";
import { GET as workerRoute } from "@/app/api/payments/worker/route";

/** #49 review — the smaller fixes. */

afterEach(() => { setGatewayTransportForTests(null); resetWebhookRateLimitForTests(); });

describe("webhook rate limit per Paymob account", () => {
  it("answers 429 past the per-minute limit for one account, without touching another account", async () => {
    const s = await seedGatewayTenant();
    const forged = paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: "1", amountMinor: 1, hmacSecret: "attacker" });
    for (let i = 0; i < WEBHOOK_LIMIT_PER_MINUTE; i++) expect((await ingestGatewayWebhook("paymob", forged)).http).toBe(401);
    expect(await ingestGatewayWebhook("paymob", forged)).toEqual({ http: 429, outcome: "rate_limited" });
    const other = paymobCallback({ profileId: "999999999", gatewayOrderId: "1", amountMinor: 1 });
    expect((await ingestGatewayWebhook("paymob", other)).http).toBe(200);
  });
});

describe("the payments worker route", () => {
  const call = (auth?: string) => workerRoute(new NextRequest("http://localhost/api/payments/worker", { headers: auth ? { authorization: auth } : {} }));

  it("requires the exact CRON_SECRET bearer", async () => {
    const saved = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "s3cret-value";
    try {
      expect((await call()).status).toBe(401);
      expect((await call("Bearer s3cret-valuf")).status).toBe(401);
      expect((await call("Bearer s3cret-value-and-more")).status).toBe(401);
      expect((await call("Bearer s3cret-value")).status).toBe(200);
      delete process.env.CRON_SECRET;
      expect((await call("Bearer ")).status).toBe(401);
    } finally {
      process.env.CRON_SECRET = saved;
    }
  });
});

describe("sales by payment method", () => {
  it("reports an online wallet payment as wallet", async () => {
    const s = await seedGatewayTenant();
    const p = await placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona Ali", customerPhone: "01012345678",
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], paymentMethod: "wallet",
    });
    await startOrderPayment(s.tenantId, { orderId: p.orderId, payerEmail: "a@example.com" });
    const [a] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, p.orderId)));
    await ingestGatewayWebhook("paymob", paymobCallback({ profileId: s.paymob.profileId, gatewayOrderId: a.gatewayOrderId!, amountMinor: a.amountMinor, sourceType: "wallet" }));
    const rows = await getSalesByPaymentMethod(s.tenantId, 1);
    expect(rows.map((r) => r.method)).toContain("wallet");
  });
});

describe("connectGateway under a race", () => {
  it("two stores connecting the same Paymob account at once: one wins, the other gets GatewayAccountInUseError", async () => {
    const a = await seedGatewayTenant({ connect: false });
    const b = await seedGatewayTenant({ connect: false });
    b.paymob.profileId = a.paymob.profileId;
    setGatewayTransportForTests(a.paymob);
    const results = await Promise.allSettled([a, b].map((s) => connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, {
      provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "1",
    })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(GatewayAccountInUseError);
  });
});
