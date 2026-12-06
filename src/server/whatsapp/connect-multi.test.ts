import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { auditEvents } from "@/server/audit/schema";
import { QuotaExceededError } from "@/server/entitlements";
import { whatsappAccounts, whatsappTemplates } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { linkAccount } from "./linking";
import { connectAccount } from "./connect";
import { resolveToken } from "./secrets";
import { WhatsappNumberAlreadyLinkedError, WhatsappSignupFailedError } from "./errors";

const audit = {
  fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
};
const ENV = {
  WHATSAPP_APP_ID: "1234567890", WHATSAPP_APP_SECRET: "app-secret",
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "cfg-987",
  WHATSAPP_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

let n = 0;
async function seedTenant(plan: "pro" | "growth" = "growth") { // growth: whatsapp_numbers = 2
  const [t] = await db.insert(tenants).values({
    slug: `wa-multi-${n++}`, name: "Roma", country: "EG", vertical: "restaurant", status: "active",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, plan);
  return t.id;
}

const N1 = { phoneNumberId: "pn-m1", displayPhoneNumber: "+20 10 0000 0001" };
const N2 = { phoneNumberId: "pn-m2", displayPhoneNumber: "+20 10 0000 0002" };
const N3 = { phoneNumberId: "pn-m3", displayPhoneNumber: "+20 10 0000 0003" };

describe("a Meta business account with several numbers", () => {
  it("links the number the merchant selected in the popup, not the first on the account", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-m", numbers: [N1, N2] }] });

    const account = await linkAccount(tenantId, { code: "c", selection: { wabaId: "waba-m", phoneNumberId: "pn-m2" } }, audit, meta);

    expect(account).toMatchObject({ wabaId: "waba-m", phoneNumberId: "pn-m2", displayPhoneNumber: N2.displayPhoneNumber });
  });

  it("lets a second number on the same account be connected, within the plan's quota", async () => {
    const tenantId = await seedTenant("growth");
    const meta = new FakeWhatsAppProvider();
    const assets = [{ wabaId: "waba-m", numbers: [N1, N2] }];
    meta.onSignup("c1", { accessToken: "tok-1", assets });
    meta.onSignup("c2", { accessToken: "tok-2", assets });

    await linkAccount(tenantId, { code: "c1", selection: { phoneNumberId: "pn-m1" } }, audit, meta);
    await linkAccount(tenantId, { code: "c2", selection: { phoneNumberId: "pn-m2" } }, audit, meta);

    const rows = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.tenantId, tenantId));
    expect(rows.map((r) => r.phoneNumberId).sort()).toEqual(["pn-m1", "pn-m2"]);
    expect(rows.every((r) => r.status === "active" && r.wabaId === "waba-m")).toBe(true);
  });

  it("when only the account was reported (coexistence), links the number that is not connected yet", async () => {
    const tenantId = await seedTenant("growth");
    const meta = new FakeWhatsAppProvider();
    const assets = [{ wabaId: "waba-m", numbers: [N1, N2] }];
    meta.onSignup("c1", { accessToken: "tok-1", assets });
    meta.onSignup("c2", { accessToken: "tok-2", assets });
    await linkAccount(tenantId, { code: "c1", selection: { phoneNumberId: "pn-m1" } }, audit, meta);

    const second = await linkAccount(tenantId, { code: "c2", selection: { wabaId: "waba-m" } }, audit, meta);

    expect(second.phoneNumberId).toBe("pn-m2");
  });

  it("refuses to guess when the account has several unconnected numbers and none was selected", async () => {
    const tenantId = await seedTenant("growth");
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-m", numbers: [N1, N2, N3] }] });

    const err = await connectAccount(tenantId, "c", audit, meta, { wabaId: "waba-m" }).catch((e) => e);

    expect(err).toBeInstanceOf(WhatsappSignupFailedError);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
    expect(meta.subscribed).toEqual([]);
  });

  it("refuses a selection naming a number the signup does not cover", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-m", numbers: [N1] }] });

    const err = await connectAccount(tenantId, "c", audit, meta, { phoneNumberId: "pn-of-another-merchant" }).catch((e) => e);

    expect(err).toBeInstanceOf(WhatsappSignupFailedError);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });
});

describe("linking order of operations", () => {
  it("does not subscribe the app to a business account whose number another store already holds", async () => {
    const t1 = await seedTenant();
    const t2 = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    const assets = [{ wabaId: "waba-x", numbers: [N1] }];
    meta.onSignup("c1", { accessToken: "tok-1", assets });
    meta.onSignup("c2", { accessToken: "tok-2", assets });
    await linkAccount(t1, { code: "c1" }, audit, meta);
    meta.subscribed.length = 0;

    await expect(linkAccount(t2, { code: "c2" }, audit, meta)).rejects.toBeInstanceOf(WhatsappNumberAlreadyLinkedError);

    expect(meta.subscribed).toEqual([]);
  });

  it("subscribes the app to the business account when the link goes through", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-s", numbers: [N1] }] });

    await linkAccount(tenantId, { code: "c" }, audit, meta);

    expect(meta.subscribed).toEqual(["waba-s"]);
  });

  it("links nothing when Meta refuses the webhook subscription — a number that cannot receive is not connected", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-s", numbers: [N1] }] });
    meta.failSubscribe = new Error("WhatsApp webhook subscription failed: 403");

    await expect(linkAccount(tenantId, { code: "c" }, audit, meta)).rejects.toThrow(/subscription/);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });

  it("holds the plan's number quota under two simultaneous links", async () => {
    const tenantId = await seedTenant("pro"); // quota: 1
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c1", { accessToken: "tok-1", assets: [{ wabaId: "waba-q", numbers: [N1] }] });
    meta.onSignup("c2", { accessToken: "tok-2", assets: [{ wabaId: "waba-r", numbers: [N2] }] });

    const results = await Promise.allSettled([
      linkAccount(tenantId, { code: "c1" }, audit, meta),
      linkAccount(tenantId, { code: "c2" }, audit, meta),
    ]);

    const rows = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.tenantId, tenantId));
    expect(rows.filter((r) => r.status === "active")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(QuotaExceededError);
  });
});

describe("reconnecting a number the store already has", () => {
  it("replaces its token and clears 'needs reconnecting' instead of refusing or duplicating it", async () => {
    const tenantId = await seedTenant("pro");
    const meta = new FakeWhatsAppProvider();
    const assets = [{ wabaId: "waba-rc", numbers: [N1] }];
    meta.onSignup("c1", { accessToken: "token-old", assets });
    meta.onSignup("c2", { accessToken: "token-new", assets });
    const first = await linkAccount(tenantId, { code: "c1" }, audit, meta);
    await db.update(whatsappAccounts).set({ needsReconnectAt: new Date() }).where(eq(whatsappAccounts.id, first.id));

    const again = await linkAccount(tenantId, { code: "c2" }, audit, meta);

    expect(again.id).toBe(first.id);
    expect(again.needsReconnectAt).toBeNull();
    expect(await db.select().from(whatsappAccounts)).toHaveLength(1);
    expect(await resolveToken(again)).toBe("token-new");
    const audits = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(audits.filter((a) => a.action === "whatsapp.account_relinked")).toHaveLength(1);
  });
});

describe("reconnecting on a business account with several connected numbers", () => {
  it("reconnects the number that needs it when the signup reported only the account", async () => {
    const tenantId = await seedTenant("growth");
    const meta = new FakeWhatsAppProvider();
    const assets = [{ wabaId: "waba-rc2", numbers: [N1, N2] }];
    meta.onSignup("c1", { accessToken: "tok-1", assets });
    meta.onSignup("c2", { accessToken: "tok-2", assets });
    meta.onSignup("c3", { accessToken: "tok-3", assets });
    await linkAccount(tenantId, { code: "c1", selection: { phoneNumberId: "pn-m1" } }, audit, meta);
    const second = await linkAccount(tenantId, { code: "c2", selection: { phoneNumberId: "pn-m2" } }, audit, meta);
    await db.update(whatsappAccounts).set({ needsReconnectAt: new Date() }).where(eq(whatsappAccounts.id, second.id));

    const again = await linkAccount(tenantId, { code: "c3", selection: { wabaId: "waba-rc2" } }, audit, meta);

    expect(again.id).toBe(second.id);
    expect(again.needsReconnectAt).toBeNull();
    expect(await resolveToken(again)).toBe("tok-3");
  });
});

describe("template status at link time", () => {
  it("picks up a template Meta approved BEFORE the number was connected", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-t", numbers: [N1] }] });
    meta.templates.set("waba-t", [
      { id: "900", name: "order_confirmed", language: "en_US", status: "APPROVED" },
      { id: "901", name: "order_ready", language: "en_US", status: "PENDING" },
    ]);

    const account = await linkAccount(tenantId, { code: "c" }, audit, meta);

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates).where(eq(whatsappTemplates.accountId, account.id)));
    expect(rows.map((r) => [r.name, r.language, r.status]).sort()).toEqual([
      ["order_confirmed", "en_US", "approved"], ["order_ready", "en_US", "pending"],
    ]);
  });

  it("still links when the template lookup fails — it can be refreshed later", async () => {
    const tenantId = await seedTenant();
    const meta = new FakeWhatsAppProvider();
    meta.onSignup("c", { accessToken: "tok", assets: [{ wabaId: "waba-t2", numbers: [N1] }] });
    meta.failListTemplates = new Error("WhatsApp template list failed: 500");

    await expect(linkAccount(tenantId, { code: "c" }, audit, meta)).resolves.toMatchObject({ status: "active" });
  });
});
