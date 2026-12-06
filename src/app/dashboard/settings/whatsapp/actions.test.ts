import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import type { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";

/**
 * The dashboard's connect and disconnect actions, end to end against the FAKE
 * provider: the only thing replaced is the class that would call Meta. Auth,
 * the plan checks, linking, the encrypted token store and the audit trail are
 * all real.
 */
const redirectMock = vi.fn((path: string) => {
  const err = new Error(`NEXT_REDIRECT: ${path}`) as Error & { digest: string };
  err.digest = `NEXT_REDIRECT;replace;${path};307;;`;
  throw err;
});
vi.mock("next/navigation", () => ({ redirect: (path: string) => redirectMock(path) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

let current: DashboardContext | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!current) throw new Error("no mock user set");
    return current;
  },
}));

vi.mock("@/server/whatsapp/cloud-api-provider", async () => {
  const { FakeWhatsAppProvider } = await import("@/server/whatsapp/fake-provider");
  const shared = new FakeWhatsAppProvider();
  class CloudApiProvider {
    send = shared.send.bind(shared);
    exchangeCode = shared.exchangeCode.bind(shared);
    subscribeApp = shared.subscribeApp.bind(shared);
    listTemplates = shared.listTemplates.bind(shared);
  }
  return { CloudApiProvider, fakeMeta: shared };
});

import * as cloud from "@/server/whatsapp/cloud-api-provider";
import { connectWhatsappAction, disconnectWhatsappAction, setDefaultWhatsappAction, refreshWhatsappTemplatesAction } from "./actions";
import { withTenant } from "@/db/with-tenant";
import { whatsappTemplates } from "@/server/whatsapp/schema";
import { WhatsAppSendError } from "@/server/whatsapp/provider";

const fakeMeta = (cloud as unknown as { fakeMeta: FakeWhatsAppProvider }).fakeMeta;

const ENV = {
  WHATSAPP_APP_ID: "1234567890",
  WHATSAPP_APP_SECRET: "app-secret",
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "cfg-987",
  WHATSAPP_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  redirectMock.mockClear();
  fakeMeta.exchanged.length = 0;
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
});
afterEach(() => {
  for (const k of Object.keys(ENV)) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

let n = 0;
async function signIn(role: "owner" | "manager" | "staff", plan: "basic" | "pro" | "growth" = "pro") {
  const i = n++;
  const [t] = await db.insert(tenants).values({
    slug: `wa-act-${i}`, name: "Roma", country: "EG", vertical: "restaurant", status: "active",
  }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, plan);
  const [u] = await db.insert(users).values({
    tenantId: t.id, name: "U", email: `u-${i}@x.com`, status: "active",
  }).returning();
  current = { user: u, tenantId: t.id, tenant: t, roleKeys: [role] } as unknown as DashboardContext;
  fakeMeta.onExchange(`code-${i}`, {
    wabaId: `waba-a${i}`, phoneNumberId: `pn-a${i}`, displayPhoneNumber: `+20 10 0000 00${i}`,
    accessToken: `token-${i}`,
  });
  return { tenantId: t.id, code: `code-${i}` };
}

describe("connectWhatsappAction", () => {
  it("lets an owner connect a number with nothing but the signup code", async () => {
    const { tenantId, code } = await signIn("owner");

    const result = await connectWhatsappAction(code);

    expect(result).toBeUndefined();
    const rows = await db.select().from(whatsappAccounts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId, status: "active" });
  });

  it("sends a manager to the denial screen without contacting Meta — connecting is owner-only", async () => {
    const { code } = await signIn("manager");

    await expect(connectWhatsappAction(code)).rejects.toThrow(/NEXT_REDIRECT/);

    expect(redirectMock).toHaveBeenCalledWith(expect.stringContaining("/dashboard/denied"));
    expect(fakeMeta.exchanged).toEqual([]);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });

  it("returns the plan's refusal as a message instead of throwing", async () => {
    const { code } = await signIn("owner", "basic");

    const result = await connectWhatsappAction(code);

    expect(result?.error).toMatch(/plan/i);
    expect(await db.select().from(whatsappAccounts)).toHaveLength(0);
  });

  it("returns 'not available yet' when the deployment has no Meta app configured", async () => {
    const { code } = await signIn("owner");
    delete process.env.WHATSAPP_APP_ID;

    const result = await connectWhatsappAction(code);

    expect(result?.error).toMatch(/isn't available yet/i);
    expect(fakeMeta.exchanged).toEqual([]);
  });
});

describe("disconnectWhatsappAction", () => {
  it("lets an owner disconnect a connected number", async () => {
    const { code } = await signIn("owner");
    await connectWhatsappAction(code);
    const [account] = await db.select().from(whatsappAccounts);

    await disconnectWhatsappAction(account.id);

    const [after] = await db.select().from(whatsappAccounts);
    expect(after.status).toBe("disconnected");
  });

  it("refuses a manager", async () => {
    const { code } = await signIn("owner");
    await connectWhatsappAction(code);
    const [account] = await db.select().from(whatsappAccounts);
    current = { ...current!, roleKeys: ["manager"] } as DashboardContext;

    await expect(disconnectWhatsappAction(account.id)).rejects.toThrow(/NEXT_REDIRECT/);

    const [after] = await db.select().from(whatsappAccounts);
    expect(after.status).toBe("active");
  });
});

describe("connectWhatsappAction with the popup's selection", () => {
  it("links the number the merchant picked on a business account with several", async () => {
    const { tenantId } = await signIn("owner");
    fakeMeta.onSignup("multi", {
      accessToken: "tok",
      assets: [{ wabaId: "111", numbers: [
        { phoneNumberId: "9001", displayPhoneNumber: "+20 10 0000 9001" },
        { phoneNumberId: "9002", displayPhoneNumber: "+20 10 0000 9002" },
      ] }],
    });

    const result = await connectWhatsappAction("multi", { wabaId: "111", phoneNumberId: "9002" });

    expect(result).toBeUndefined();
    const [row] = await db.select().from(whatsappAccounts);
    expect(row).toMatchObject({ tenantId, phoneNumberId: "9002" });
  });

  it("ignores a selection that is not shaped like Meta ids, rather than passing it on", async () => {
    await signIn("owner");
    fakeMeta.onSignup("single", {
      accessToken: "tok", assets: [{ wabaId: "222", numbers: [{ phoneNumberId: "9003", displayPhoneNumber: "+20 10 0000 9003" }] }],
    });

    const result = await connectWhatsappAction("single", { wabaId: { $ne: null }, phoneNumberId: "9003; DROP" } as never);

    expect(result).toBeUndefined();
    expect((await db.select().from(whatsappAccounts))[0].phoneNumberId).toBe("9003");
  });
});

describe("setDefaultWhatsappAction", () => {
  it("lets an owner choose the default number and refuses a manager", async () => {
    const { tenantId, code } = await signIn("owner", "growth");
    await connectWhatsappAction(code);
    const [second] = await db.insert(whatsappAccounts).values({
      tenantId, wabaId: "w2", phoneNumberId: "pn-second", displayPhoneNumber: "+20 11 0000 0002", tokenRef: "env://X", status: "active",
    }).returning();

    await setDefaultWhatsappAction(second.id);
    expect((await db.select().from(whatsappAccounts)).filter((a) => a.isDefault).map((a) => a.id)).toEqual([second.id]);

    current = { ...current!, roleKeys: ["manager"] } as DashboardContext;
    const [first] = (await db.select().from(whatsappAccounts)).filter((a) => a.id !== second.id);
    await expect(setDefaultWhatsappAction(first.id)).rejects.toThrow(/NEXT_REDIRECT/);
    expect((await db.select().from(whatsappAccounts)).filter((a) => a.isDefault).map((a) => a.id)).toEqual([second.id]);
  });
});

describe("refreshWhatsappTemplatesAction", () => {
  it("pulls template status from Meta for a manager — it changes nothing a manager could not already see", async () => {
    const { tenantId, code } = await signIn("owner");
    await connectWhatsappAction(code);
    const [account] = await db.select().from(whatsappAccounts);
    fakeMeta.templates.set(account.wabaId, [{ id: "1", name: "order_confirmed", language: "en_US", status: "APPROVED" }]);
    current = { ...current!, roleKeys: ["manager"] } as DashboardContext;

    const result = await refreshWhatsappTemplatesAction(account.id);

    expect(result).toBeUndefined();
    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(rows.map((r) => [r.name, r.status])).toEqual([["order_confirmed", "approved"]]);
  });

  it("says the number needs reconnecting, and flags it, when Meta rejects the token", async () => {
    const { code } = await signIn("owner");
    await connectWhatsappAction(code);
    const [account] = await db.select().from(whatsappAccounts);
    fakeMeta.failListTemplates = new WhatsAppSendError(401);

    const result = await refreshWhatsappTemplatesAction(account.id);
    fakeMeta.failListTemplates = null;

    expect(result?.error).toMatch(/reconnect/i);
    expect((await db.select().from(whatsappAccounts))[0].needsReconnectAt).not.toBeNull();
  });

  it("returns a plain message when Meta cannot be reached", async () => {
    const { code } = await signIn("owner");
    await connectWhatsappAction(code);
    const [account] = await db.select().from(whatsappAccounts);
    fakeMeta.failListTemplates = new Error("WhatsApp template list failed: 500");

    const result = await refreshWhatsappTemplatesAction(account.id);
    fakeMeta.failListTemplates = null;

    expect(result?.error).toMatch(/try again/i);
  });
});
