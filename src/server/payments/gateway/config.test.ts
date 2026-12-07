import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { paymentGatewayConfigs, paymentGatewayAccounts } from "./schema";
import {
  connectGateway, testGatewayConnection, disconnectGateway, setPaymentWindow, getGatewaySummary,
  getCheckoutGatewayMethods, resolveGatewayTenant,
} from "./config";
import { GatewayAccountInUseError, GatewayConfigInvalidError, GatewayConnectionTestError } from "./errors";
import { seedGatewayTenant, TEST_KEYS, ALL_SECRET_VALUES, ScriptedPaymob } from "./test-support";
import { setGatewayTransportForTests } from "./registry";

afterEach(() => setGatewayTransportForTests(null));

async function auditRows(tenantId: string) {
  return withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.tenantId, tenantId)));
}

describe("connectGateway", () => {
  it("tests the API key through the transport, learns the account id from Paymob, seals the keys and audits without a secret", async () => {
    const s = await seedGatewayTenant({ connect: false });
    const summary = await connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, {
      provider: "paymob", mode: "test", ...TEST_KEYS, cardIntegrationId: "4097558", walletIntegrationId: " ",
    });

    expect(s.paymob.sent.map((r) => new URL(r.url).pathname)).toEqual(["/api/auth/tokens"]);
    expect(summary).toMatchObject({ provider: "paymob", mode: "test", merchantAccountId: s.paymob.profileId, cardIntegrationId: "4097558", walletIntegrationId: null, paymentWindowMinutes: 30, lastTestOk: true });
    expect(JSON.stringify(summary)).not.toMatch(new RegExp(ALL_SECRET_VALUES.join("|")));

    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(paymentGatewayConfigs));
    for (const v of ALL_SECRET_VALUES) expect(row.credentialsCiphertext).not.toContain(v);
    expect(await resolveGatewayTenant("paymob", s.paymob.profileId)).toBe(s.tenantId);
    // #49 review: a TEST-mode connection is offered to the owner's preview only, never to shoppers.
    expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual([]);
    expect(await getCheckoutGatewayMethods(s.tenantId, { preview: true })).toEqual(["card"]);

    const audits = await auditRows(s.tenantId);
    const connected = audits.find((a) => a.action === "payment_gateway.connected");
    expect(connected).toBeDefined();
    const serialized = JSON.stringify(audits);
    for (const v of [...ALL_SECRET_VALUES, TEST_KEYS.publicKey]) expect(serialized).not.toContain(v);
  });

  it("stores nothing when Paymob rejects the key or cannot be reached", async () => {
    const s = await seedGatewayTenant({ connect: false });
    s.paymob.auth = "unauthorized";
    await expect(connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, { provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "1" }))
      .rejects.toMatchObject({ reason: "unauthorized" });
    s.paymob.auth = "timeout";
    const err = await connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, { provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayConnectionTestError);
    for (const v of ALL_SECRET_VALUES) expect(String((err as Error).message)).not.toContain(v);
    expect(await getGatewaySummary(s.tenantId)).toBeNull();
    expect(await db.select().from(paymentGatewayAccounts)).toEqual([]);
  });

  it("validates fields before calling Paymob", async () => {
    const s = await seedGatewayTenant({ connect: false });
    const base = { provider: "paymob" as const, mode: "test" as const, ...TEST_KEYS, cardIntegrationId: "1" };
    for (const [patch, field] of [
      [{ secretKey: "" }, "secretKey"], [{ hmacSecret: "  " }, "hmacSecret"], [{ apiKey: "a b" }, "apiKey"],
      [{ cardIntegrationId: "", walletIntegrationId: "" }, "integrationIds"], [{ cardIntegrationId: "12a" }, "integrationIds"],
      [{ mode: "prod" }, "mode"], [{ paymentWindowMinutes: 5 }, "window"],
    ] as const) {
      await expect(connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, { ...base, ...patch } as never)).rejects.toMatchObject({ field });
    }
    expect(s.paymob.sent).toHaveLength(0);
  });

  it("refuses to connect without a platform credential key", async () => {
    const s = await seedGatewayTenant({ connect: false });
    const saved = process.env.PAYMENT_CREDENTIALS_KEY;
    delete process.env.PAYMENT_CREDENTIALS_KEY;
    try {
      await expect(connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, { provider: "paymob", mode: "test", ...TEST_KEYS, cardIntegrationId: "1" }))
        .rejects.toMatchObject({ field: "encryption" });
      expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual([]);
    } finally {
      process.env.PAYMENT_CREDENTIALS_KEY = saved;
    }
  });

  it("refuses a Paymob account that another store has connected", async () => {
    const a = await seedGatewayTenant();
    const b = await seedGatewayTenant({ connect: false });
    b.paymob.profileId = a.paymob.profileId;
    await expect(connectGateway({ tenantId: b.tenantId, userId: b.ownerId }, { provider: "paymob", mode: "test", ...TEST_KEYS, cardIntegrationId: "1" }))
      .rejects.toBeInstanceOf(GatewayAccountInUseError);
    expect(await resolveGatewayTenant("paymob", a.paymob.profileId)).toBe(a.tenantId);
  });

  it("reconnecting with a different account re-routes webhooks to the new account only", async () => {
    const s = await seedGatewayTenant();
    const old = s.paymob.profileId;
    s.paymob.profileId = "999111";
    await connectGateway({ tenantId: s.tenantId, userId: s.ownerId }, { provider: "paymob", mode: "live", ...TEST_KEYS, cardIntegrationId: "1" });
    expect(await resolveGatewayTenant("paymob", old)).toBeNull();
    expect(await resolveGatewayTenant("paymob", "999111")).toBe(s.tenantId);
    expect((await getGatewaySummary(s.tenantId))?.mode).toBe("live");
  });
});

describe("testGatewayConnection / disconnect / window", () => {
  it("re-tests with the stored keys and records the result", async () => {
    const s = await seedGatewayTenant();
    expect(await testGatewayConnection({ tenantId: s.tenantId, userId: s.ownerId })).toEqual({ ok: true });
    const auth = s.paymob.sent.filter((r) => r.url.endsWith("/api/auth/tokens")).at(-1)!;
    expect(auth.body).toEqual({ api_key: TEST_KEYS.apiKey });

    s.paymob.auth = "unauthorized";
    expect(await testGatewayConnection({ tenantId: s.tenantId, userId: s.ownerId })).toEqual({ ok: false, reason: "unauthorized" });
    expect((await getGatewaySummary(s.tenantId))?.lastTestOk).toBe(false);

    s.paymob.auth = "ok";
    s.paymob.profileId = "1";
    expect(await testGatewayConnection({ tenantId: s.tenantId, userId: s.ownerId })).toEqual({ ok: false, reason: "account_changed" });
    expect((await auditRows(s.tenantId)).filter((a) => a.action === "payment_gateway.tested")).toHaveLength(3);
  });

  it("disconnect deletes the sealed keys and the routing, and checkout stops offering card/wallet", async () => {
    const s = await seedGatewayTenant();
    expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual(["card", "wallet"]);
    await disconnectGateway({ tenantId: s.tenantId, userId: s.ownerId });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(paymentGatewayConfigs))).toEqual([]);
    expect(await resolveGatewayTenant("paymob", s.paymob.profileId)).toBeNull();
    expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual([]);
    expect((await auditRows(s.tenantId)).some((a) => a.action === "payment_gateway.disconnected")).toBe(true);
  });

  it("sets the payment window within bounds, audited", async () => {
    const s = await seedGatewayTenant();
    await setPaymentWindow({ tenantId: s.tenantId, userId: s.ownerId }, 45);
    expect((await getGatewaySummary(s.tenantId))?.paymentWindowMinutes).toBe(45);
    await expect(setPaymentWindow({ tenantId: s.tenantId, userId: s.ownerId }, 121)).rejects.toBeInstanceOf(GatewayConfigInvalidError);
    expect((await auditRows(s.tenantId)).some((a) => a.action === "payment_gateway.window_changed")).toBe(true);
  });

  it("no tenant without a connection sees any gateway method", async () => {
    const s = await seedGatewayTenant({ connect: false });
    setGatewayTransportForTests(new ScriptedPaymob());
    expect(await getCheckoutGatewayMethods(s.tenantId)).toEqual([]);
  });
});
