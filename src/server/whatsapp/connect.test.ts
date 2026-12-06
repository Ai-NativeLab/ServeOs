import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { auditEvents } from "@/server/audit/schema";
import { FeatureNotAvailableError, QuotaExceededError } from "@/server/entitlements";
import { whatsappAccounts, whatsappAccountSecrets } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { linkAccount, unlinkAccount, WhatsappNumberAlreadyLinkedError } from "./linking";
import { resolveToken } from "./secrets";
import { connectAccount, getWhatsappConnectState, whatsappConnectConfig, WhatsappNotConfiguredError } from "./connect";
import { WhatsappSignupFailedError } from "./errors";
import { recordTemplateStatus } from "./templates";

const audit = {
  fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
};

const CONNECT_ENV = {
  WHATSAPP_APP_ID: "1234567890",
  WHATSAPP_APP_SECRET: "app-secret",
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "cfg-987",
  WHATSAPP_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const [k, v] of Object.entries(CONNECT_ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterEach(() => {
  for (const k of Object.keys(CONNECT_ENV)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

let n = 0;
async function seedTenant(plan: "basic" | "pro" | "growth" = "pro") {
  const [t] = await db.insert(tenants).values({
    slug: `wa-conn-${n++}`, name: "Roma", country: "EG", vertical: "restaurant", status: "active",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, plan);
  return t.id;
}

/** What Meta hands back for a code, as the fake plays it. */
const meta = (i: number) => ({
  wabaId: `waba-${i}`, phoneNumberId: `pn-${i}`, displayPhoneNumber: `+20 10 0000 000${i}`,
  accessToken: `EAAG-business-token-${i}`,
});

describe("a merchant connects a WhatsApp number from the dashboard", () => {
  it("links the number Meta returns for the signup code, with no developer step", async () => {
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("code-from-embedded-signup", meta(1));

    const account = await linkAccount(tenantId, { code: "code-from-embedded-signup" }, audit, provider);

    expect(account).toMatchObject({
      tenantId, wabaId: "waba-1", phoneNumberId: "pn-1", displayPhoneNumber: "+20 10 0000 0001", status: "active",
    });
    const state = await getWhatsappConnectState(tenantId);
    expect(state.accounts.map((a) => [a.displayPhoneNumber, a.status])).toEqual([["+20 10 0000 0001", "active"]]);

    // The connected number can send straight away: the token Meta issued is
    // resolvable for this account without anyone setting an env var for it.
    expect(await resolveToken(account)).toBe("EAAG-business-token-1");
    const sent = await provider.send(account, "201012345678", { kind: "text", body: "hi" });
    expect(sent).toMatch(/^wamid\.fake/);
  });

  it("never stores the token in the clear, and never on the unprotected accounts table", async () => {
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(2));

    const account = await linkAccount(tenantId, { code: "c" }, audit, provider);

    expect(account.tokenRef).toBe(`db://${account.id}`);
    expect(JSON.stringify(await db.select().from(whatsappAccounts))).not.toContain("EAAG-business-token-2");
    const [secret] = await withTenant(tenantId, (tx) => tx.select().from(whatsappAccountSecrets));
    expect(secret.ciphertext).not.toContain("EAAG-business-token-2");
    // …and the secrets table is tenant-scoped: another tenant's context sees nothing.
    const other = await seedTenant();
    expect(await withTenant(other, (tx) => tx.select().from(whatsappAccountSecrets))).toHaveLength(0);
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(JSON.stringify(audits)).not.toContain("EAAG-business-token-2");
  });

  it("refuses a plan without the WhatsApp feature before spending the signup code", async () => {
    const tenantId = await seedTenant("basic");
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(3));

    await expect(linkAccount(tenantId, { code: "c" }, audit, provider)).rejects.toBeInstanceOf(FeatureNotAvailableError);
    expect(provider.exchanged).toEqual([]);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });

  it("refuses a second number once the plan's number quota is used", async () => {
    const tenantId = await seedTenant("pro"); // pro: whatsapp_numbers = 1
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c1", meta(4));
    provider.onExchange("c2", meta(5));
    await linkAccount(tenantId, { code: "c1" }, audit, provider);

    await expect(linkAccount(tenantId, { code: "c2" }, audit, provider)).rejects.toBeInstanceOf(QuotaExceededError);
    expect(provider.exchanged).toEqual(["c1"]);
  });

  it("refuses a number another tenant has connected, with a message a merchant can act on", async () => {
    const t1 = await seedTenant();
    const t2 = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c1", meta(6));
    provider.onExchange("c2", meta(6));
    await linkAccount(t1, { code: "c1" }, audit, provider);

    const err = await linkAccount(t2, { code: "c2" }, audit, provider).catch((e) => e);
    expect(err).toBeInstanceOf(WhatsappNumberAlreadyLinkedError);
    expect(err.messageFor("en")).toMatch(/already connected/i);
    expect(await withTenant(t2, (tx) => tx.select().from(whatsappAccountSecrets))).toHaveLength(0);
  });

  it("refuses to link when the deployment cannot protect the token", async () => {
    delete process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY;
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(7));

    await expect(linkAccount(tenantId, { code: "c" }, audit, provider)).rejects.toBeInstanceOf(WhatsappNotConfiguredError);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });

  it("the dashboard step refuses before spending the signup code when the deployment is not configured", async () => {
    delete process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID;
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(13));

    await expect(connectAccount(tenantId, "c", audit, provider)).rejects.toBeInstanceOf(WhatsappNotConfiguredError);
    expect(provider.exchanged).toEqual([]);
  });

  it("the dashboard step turns a code Meta refuses into one safe message, with nothing linked", async () => {
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider(); // no code scripted: every exchange is refused

    const err = await connectAccount(tenantId, "expired-code", audit, provider).catch((e) => e);

    expect(err).toBeInstanceOf(WhatsappSignupFailedError);
    expect(err.messageFor("en")).toMatch(/try again/i);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });
});

describe("a merchant disconnects a number", () => {
  it("stops routing to it, destroys its token, frees the quota and audits the change", async () => {
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c1", meta(8));
    provider.onExchange("c2", meta(9));
    const account = await linkAccount(tenantId, { code: "c1" }, audit, provider);

    await unlinkAccount(tenantId, account.id, audit);

    const [row] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, account.id));
    expect(row.status).toBe("disconnected");
    expect(await withTenant(tenantId, (tx) => tx.select().from(whatsappAccountSecrets))).toHaveLength(0);
    await expect(resolveToken(row)).rejects.toThrow();
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(audits.filter((a) => a.action === "whatsapp.account_unlinked")).toHaveLength(1);

    // The slot is free again: the same plan can connect another number.
    await expect(linkAccount(tenantId, { code: "c2" }, audit, provider)).resolves.toMatchObject({ status: "active" });
  });

  it("treats a malformed account id as nothing to disconnect, not as a database error", async () => {
    const tenantId = await seedTenant();
    await expect(unlinkAccount(tenantId, "not-a-uuid", audit)).resolves.toBeUndefined();
  });

  it("cannot disconnect another tenant's number", async () => {
    const t1 = await seedTenant();
    const t2 = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(10));
    const account = await linkAccount(t1, { code: "c" }, audit, provider);

    await unlinkAccount(t2, account.id, audit);

    const [row] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, account.id));
    expect(row.status).toBe("active");
  });
});

describe("what the settings page is told", () => {
  it("says connection is not available yet when the Meta app is not configured, instead of failing", async () => {
    delete process.env.WHATSAPP_APP_ID;
    delete process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID;
    const tenantId = await seedTenant();

    expect(whatsappConnectConfig()).toEqual({
      available: false, missing: ["WHATSAPP_APP_ID", "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID"],
    });
    const state = await getWhatsappConnectState(tenantId);
    expect(state.config.available).toBe(false);
    expect(state.canConnect).toBe(false);
    expect(state.blockedBy).toBe("not_configured");
  });

  it("hands the page the public app id and config id when everything is set", async () => {
    const tenantId = await seedTenant();
    const state = await getWhatsappConnectState(tenantId);
    expect(state.config).toEqual({ available: true, appId: "1234567890", configId: "cfg-987", graphVersion: "v21.0" });
    expect(state.canConnect).toBe(true);
    expect(state.blockedBy).toBeNull();
    expect(JSON.stringify(state)).not.toContain("app-secret");
  });

  it("reports a plan without WhatsApp and a used-up quota as the reason connecting is blocked", async () => {
    const basic = await seedTenant("basic");
    expect((await getWhatsappConnectState(basic)).blockedBy).toBe("plan");

    const pro = await seedTenant("pro");
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(11));
    await linkAccount(pro, { code: "c" }, audit, provider);
    const state = await getWhatsappConnectState(pro);
    expect(state.blockedBy).toBe("quota");
    expect(state.numbersLimit).toBe(1);
  });

  it("shows each connected number's order-update template status", async () => {
    const tenantId = await seedTenant();
    const provider = new FakeWhatsAppProvider();
    provider.onExchange("c", meta(12));
    await linkAccount(tenantId, { code: "c" }, audit, provider);
    await recordTemplateStatus("waba-12", {
      name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null,
    });

    const [account] = (await getWhatsappConnectState(tenantId)).accounts;
    expect(account.templates.map((t) => [t.event, t.status])).toEqual([
      ["confirmed", "approved"], ["ready", null], ["out_for_delivery", null],
    ]);
  });
});
