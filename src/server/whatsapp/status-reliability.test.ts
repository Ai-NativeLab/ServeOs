import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users, roles, userRoles } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { whatsappStatusQueue, whatsappConversations, whatsappAccounts, whatsappAccountSecrets } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { WhatsAppSendError } from "./provider";
import { drainWhatsappStatus, STATUS_MAX_ATTEMPTS, statusRetryDelayMs } from "./status-worker";
import { storeAccountToken } from "./secrets";
import { CloudApiProvider } from "./cloud-api-provider";
import { getWhatsappConnectState } from "./connect";
import { handleInbound } from "./runner";
import { seedWhatsappContext, inboundText } from "./test-helpers";

const HOUR = 60 * 60 * 1000;
const WA = "201012345678";
type Ctx = Awaited<ReturnType<typeof seedWhatsappContext>> & { staffId: string };

/** A store with an owner, and one in-window WhatsApp order just confirmed. */
async function seedQueued(opts: { confirm?: boolean } = {}): Promise<Ctx & { orderId: string }> {
  const ctx = await seedWhatsappContext();
  const [owner] = await db.insert(users).values({
    tenantId: ctx.tenantId, name: "O", email: `rel-${ctx.tenantId.slice(0, 6)}@x.com`, status: "active",
  }).returning();
  const [role] = await db.insert(roles).values({ tenantId: ctx.tenantId, key: "owner", name: "owner" }).returning();
  await db.insert(userRoles).values({ userId: owner.id, roleId: role.id });
  await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappConversations).values({
    tenantId: ctx.tenantId, accountId: ctx.account.id, waId: WA, state: "placed", cart: [], lastInboundAt: new Date(Date.now() - 60_000),
  }));
  const order = await placeOrder(ctx.tenantId, {
    branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: `+${WA}`,
    channel: "whatsapp", lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }],
  });
  if (opts.confirm !== false) await transitionStatus(ctx.tenantId, order.orderId, "confirmed", owner.id);
  return { ...ctx, staffId: owner.id, orderId: order.orderId };
}
const rows = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
const due = (tenantId: string) => withTenant(tenantId, (tx) =>
  tx.update(whatsappStatusQueue).set({ nextAttemptAt: new Date(Date.now() - 1000) }));
const down = (message = "WhatsApp send failed: 500") => ({ send: async () => { throw new Error(message); } });

describe("WhatsApp status retry schedule", () => {
  it("is exponential from one minute, capped at two hours", () => {
    expect(statusRetryDelayMs(1)).toBe(60_000);
    expect(statusRetryDelayMs(2)).toBe(120_000);
    for (let a = 1; a <= STATUS_MAX_ATTEMPTS; a++) expect(statusRetryDelayMs(a)).toBeLessThanOrEqual(2 * HOUR);
  });

  it("keeps trying for at least 24 hours", () => {
    let horizon = 0;
    for (let a = 1; a < STATUS_MAX_ATTEMPTS; a++) horizon += statusRetryDelayMs(a);
    expect(horizon).toBeGreaterThanOrEqual(24 * HOUR);
  });

  it("survives a 30-minute Meta outage with the drain running every five minutes", async () => {
    const ctx = await seedQueued();
    for (let tick = 0; tick < 7; tick++) {
      await due(ctx.tenantId);
      await drainWhatsappStatus(down());
    }
    expect((await rows(ctx.tenantId))[0].attempts).toBeLessThan(STATUS_MAX_ATTEMPTS);

    await due(ctx.tenantId);
    const p = new FakeWhatsAppProvider();
    expect((await drainWhatsappStatus(p)).sent).toBe(1);
  });
});

describe("a status message that runs out of attempts", () => {
  async function exhaust(ctx: { tenantId: string }, message?: string) {
    await withTenant(ctx.tenantId, (tx) => tx.update(whatsappStatusQueue)
      .set({ status: "failed", attempts: STATUS_MAX_ATTEMPTS - 1, nextAttemptAt: new Date(Date.now() - 1000) })
      .where(eq(whatsappStatusQueue.status, "queued")));
    return drainWhatsappStatus(down(message));
  }
  const alerts = (tenantId: string) => withTenant(tenantId, (tx) =>
    tx.select().from(notifications).where(eq(notifications.type, "system_alert")));

  it("stores the error on every failed attempt", async () => {
    const ctx = await seedQueued();
    await drainWhatsappStatus(down("WhatsApp send failed: 503"));
    expect((await rows(ctx.tenantId))[0]).toMatchObject({ status: "failed", attempts: 1, lastError: "WhatsApp send failed: 503" });
  });

  it("is audited, alerts the owner, and is never retried", async () => {
    const ctx = await seedQueued();

    await exhaust(ctx);

    const [row] = await rows(ctx.tenantId);
    expect(row).toMatchObject({ status: "failed", attempts: STATUS_MAX_ATTEMPTS, lastError: "WhatsApp send failed: 500" });
    const audits = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.status_failed")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entityId: ctx.orderId, actorType: "system" });
    const raised = await alerts(ctx.tenantId);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ targetRole: "owner" });
    expect(raised[0].body).toContain("WhatsApp send failed: 500");

    await due(ctx.tenantId);
    const p = new FakeWhatsAppProvider();
    await drainWhatsappStatus(p);
    expect(p.sent).toHaveLength(0);
  });

  it("alerts once per cause per day, however many messages fail for it", async () => {
    const ctx = await seedQueued();
    // A second customer's order, so two different messages are in the queue —
    // from someone who also chatted recently, so theirs would be sent too.
    await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappConversations).values({
      tenantId: ctx.tenantId, accountId: ctx.account.id, waId: "201098765432", state: "placed", cart: [],
      lastInboundAt: new Date(Date.now() - 60_000),
    }));
    const second = await placeOrder(ctx.tenantId, {
      branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Sara", customerPhone: "+201098765432",
      channel: "whatsapp", lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(ctx.tenantId, second.orderId, "confirmed", ctx.staffId);

    await exhaust(ctx);

    expect((await rows(ctx.tenantId)).every((r) => r.attempts === STATUS_MAX_ATTEMPTS)).toBe(true);
    expect(await alerts(ctx.tenantId)).toHaveLength(1);
    const audits = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.status_failed")));
    expect(audits).toHaveLength(2); // every message is on the record; only the alert is deduplicated
  });

  it("alerts again for a different cause", async () => {
    const ctx = await seedQueued();
    await exhaust(ctx, "WhatsApp send failed: 500");
    await transitionStatus(ctx.tenantId, ctx.orderId, "preparing", ctx.staffId);
    await transitionStatus(ctx.tenantId, ctx.orderId, "ready", ctx.staffId);

    await exhaust(ctx, "WhatsApp send failed: 429");

    expect(await alerts(ctx.tenantId)).toHaveLength(2);
  });
});

describe("a number whose token cannot be used", () => {
  const KEY = "WHATSAPP_TOKEN_ENCRYPTION_KEY";
  let saved: string | undefined;
  beforeEach(() => { saved = process.env[KEY]; process.env[KEY] = randomBytes(32).toString("base64"); });
  afterEach(() => { if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved; });

  /** Gives the seeded number a real stored token, then changes the key under it. */
  async function loseTheKey(ctx: { tenantId: string; account: { id: string } }) {
    const ref = await withTenant(ctx.tenantId, (tx) => storeAccountToken(tx, { id: ctx.account.id, tenantId: ctx.tenantId }, "live-token"));
    await db.update(whatsappAccounts).set({ tokenRef: ref }).where(eq(whatsappAccounts.id, ctx.account.id));
    process.env[KEY] = randomBytes(32).toString("base64");
  }
  const reconnectAlerts = (tenantId: string) => withTenant(tenantId, (tx) =>
    tx.select().from(notifications).where(eq(notifications.entityType, "whatsapp_account")));

  it("is marked 'needs reconnecting' and the owner is alerted, instead of showing connected while every send fails", async () => {
    const ctx = await seedQueued();
    await loseTheKey(ctx);

    const res = await drainWhatsappStatus(new CloudApiProvider());

    expect(res.sent).toBe(0);
    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(account.status).toBe("active");
    expect(account.needsReconnectAt).not.toBeNull();
    const state = await getWhatsappConnectState(ctx.tenantId);
    expect(state.accounts[0].needsReconnect).toBe(true);
    const raised = await reconnectAlerts(ctx.tenantId);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ targetRole: "owner", severity: "critical" });
    const audits = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.account_needs_reconnect")));
    expect(audits).toHaveLength(1);
  });

  it("does not spend the message's attempts, and alerts only once", async () => {
    const ctx = await seedQueued();
    await loseTheKey(ctx);

    for (let i = 0; i < 4; i++) {
      await due(ctx.tenantId);
      await drainWhatsappStatus(new CloudApiProvider());
    }

    const [row] = await rows(ctx.tenantId);
    expect(row).toMatchObject({ status: "queued", attempts: 0 });
    expect(row.lastError).toMatch(/reconnect/i);
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(await reconnectAlerts(ctx.tenantId)).toHaveLength(1);
  });

  it("treats Meta rejecting the token (401) the same way", async () => {
    const ctx = await seedQueued();

    await drainWhatsappStatus({ send: async () => { throw new WhatsAppSendError(401); } });

    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(account.needsReconnectAt).not.toBeNull();
    expect((await rows(ctx.tenantId))[0]).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("does NOT blame the number when the deployment has no encryption key at all — that is the operator's to fix", async () => {
    const ctx = await seedQueued();
    await loseTheKey(ctx);
    delete process.env[KEY];

    for (let i = 0; i < 3; i++) {
      await due(ctx.tenantId);
      await drainWhatsappStatus(new CloudApiProvider());
    }

    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(account.needsReconnectAt).toBeNull();
    expect(await reconnectAlerts(ctx.tenantId)).toHaveLength(0);
    const [row] = await rows(ctx.tenantId);
    expect(row).toMatchObject({ status: "queued", attempts: 0 });
    expect(row.lastError).toMatch(/not configured/i);
  });

  it("treats a missing stored token the same way", async () => {
    const ctx = await seedQueued();
    await loseTheKey(ctx);
    await withTenant(ctx.tenantId, (tx) => tx.delete(whatsappAccountSecrets));

    await drainWhatsappStatus(new CloudApiProvider());

    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(account.needsReconnectAt).not.toBeNull();
  });
});

describe("the entitlement check", () => {
  it("leaves the batch for the next run when it errors — a hiccup is not 'no longer on the plan'", async () => {
    const ctx = await seedQueued();
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p, { isEntitled: async () => { throw new Error("connection reset"); } });

    expect(res).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect((await rows(ctx.tenantId))[0]).toMatchObject({ status: "queued", skipReason: null, attempts: 0 });
    // Nothing to wait out: the very next run sends it.
    expect((await drainWhatsappStatus(p)).sent).toBe(1);
  });
});

describe("a status that no longer applies", () => {
  it("is not sent for an order cancelled since", async () => {
    const ctx = await seedQueued();
    await transitionStatus(ctx.tenantId, ctx.orderId, "cancelled", ctx.staffId, "customer changed their mind");
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
    expect((await rows(ctx.tenantId))[0]).toMatchObject({ status: "skipped", skipReason: "stale" });
  });

  it("is not sent when the order has already moved past it — only the latest news goes", async () => {
    const ctx = await seedQueued();
    await transitionStatus(ctx.tenantId, ctx.orderId, "preparing", ctx.staffId);
    await transitionStatus(ctx.tenantId, ctx.orderId, "ready", ctx.staffId);
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res).toMatchObject({ sent: 1, skipped: 1 });
    expect(p.sent).toHaveLength(1);
    expect(JSON.stringify(p.sent[0].msg)).toMatch(/ready/i);
  });

  it("is still sent while the order is merely being prepared", async () => {
    const ctx = await seedQueued();
    await transitionStatus(ctx.tenantId, ctx.orderId, "preparing", ctx.staffId);
    const p = new FakeWhatsAppProvider();

    expect((await drainWhatsappStatus(p)).sent).toBe(1);
  });
});

describe("the drain's deadline", () => {
  it("is checked before each send, and what is left is claimable straight away", async () => {
    const ctx = await seedQueued();
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p, { budgetMs: -1 });

    expect(res.sent).toBe(0);
    expect(p.sent).toHaveLength(0);
    expect((await rows(ctx.tenantId))[0].status).toBe("queued");
    expect((await drainWhatsappStatus(p)).sent).toBe(1);
  });
});

describe("a chat reply that cannot leave because the number's credential is gone", () => {
  it("flags the number instead of failing the webhook for Meta to redeliver", async () => {
    const ctx = await seedWhatsappContext();
    const rejecting = {
      ...new FakeWhatsAppProvider(),
      send: async () => { throw new WhatsAppSendError(401); },
    } as unknown as FakeWhatsAppProvider;

    await expect(handleInbound(ctx.account, inboundText("hello"), rejecting)).resolves.toBeUndefined();

    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(account.needsReconnectAt).not.toBeNull();
  });

  it("still surfaces any other send failure", async () => {
    const ctx = await seedWhatsappContext();
    const broken = { ...new FakeWhatsAppProvider(), send: async () => { throw new WhatsAppSendError(500); } } as unknown as FakeWhatsAppProvider;
    await expect(handleInbound(ctx.account, inboundText("hello"), broken)).rejects.toThrow(/500/);
  });
});
