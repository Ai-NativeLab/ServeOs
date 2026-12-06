import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { subscriptions, plans } from "@/server/subscription/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { whatsappStatusQueue, whatsappConversations, whatsappMessages, whatsappTemplates } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { drainWhatsappStatus } from "./status-worker";
import { recordTemplateStatus } from "./templates";
import { seedWhatsappContext } from "./test-helpers";

const PHONE = "01012345678";
const WA = "201012345678";

/** A WEB order, confirmed by staff — the customer never opened a chat unless
 *  `lastInboundAgoMs` says they messaged the tenant's number that long ago. */
async function seedConfirmedWebOrder(opts: { lastInboundAgoMs?: number } = {}) {
  const seeded = await seedWhatsappContext();
  const { tenantId, branchId, productId } = seeded;
  const [u] = await db.insert(users).values({
    tenantId, name: "S", email: `s-${tenantId.slice(0, 6)}@x.com`, status: "active",
  }).returning();

  if (opts.lastInboundAgoMs !== undefined) {
    await withTenant(tenantId, (tx) => tx.insert(whatsappConversations).values({
      tenantId, waId: WA, state: "idle", cart: [],
      lastInboundAt: new Date(Date.now() - opts.lastInboundAgoMs!),
    }));
  }

  const order = await placeOrder(tenantId, {
    branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: PHONE,
    channel: "web", whatsappOptIn: true, lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
  });
  await transitionStatus(tenantId, order.orderId, "confirmed", u.id);
  return { ...seeded, orderId: order.orderId, orderNumber: order.orderNumber };
}

const TEMPLATE_ENV = [
  "WHATSAPP_TEMPLATE_ORDER_CONFIRMED", "WHATSAPP_TEMPLATE_ORDER_READY",
  "WHATSAPP_TEMPLATE_ORDER_OUT_FOR_DELIVERY", "WHATSAPP_TEMPLATE_LANGUAGE",
];
afterEach(() => { for (const k of TEMPLATE_ENV) delete process.env[k]; });

describe("status messages for a web order", () => {
  it("go out as free text when the customer messaged the connected number inside 24h", async () => {
    const { tenantId } = await seedConfirmedWebOrder({ lastInboundAgoMs: 60_000 });
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.sent).toBe(1);
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].waId).toBe(WA);
    expect(p.sent[0].msg.kind).toBe("text");
    expect(JSON.stringify(p.sent[0].msg)).toMatch(/confirmed/i);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.status).toBe("sent");
    expect(row.templateName).toBeNull();
  });

  it("is skipped as template_required when the customer never messaged and no template is approved", async () => {
    const { tenantId } = await seedConfirmedWebOrder();
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.status).toBe("skipped");
    expect(row.skipReason).toBe("template_required");
  });

  it("go out as the approved utility template when the customer never messaged", async () => {
    const { tenantId, account, orderId, orderNumber } = await seedConfirmedWebOrder();
    await recordTemplateStatus(account.wabaId, {
      name: "order_confirmed", language: "en", event: "APPROVED", templateId: "111", reason: null,
    });
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.sent).toBe(1);
    expect(p.sent[0].waId).toBe(WA);
    expect(p.sent[0].msg).toEqual({
      kind: "template", name: "order_confirmed", language: "en",
      bodyParams: [String(orderNumber), "T"], // {{1}} order number, {{2}} store name
    });

    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.status).toBe("sent");
    expect(row.templateName).toBe("order_confirmed");
    expect(row.wamid).toMatch(/^wamid\.fake/);

    const logged = await withTenant(tenantId, (tx) =>
      tx.select().from(whatsappMessages).where(eq(whatsappMessages.direction, "outbound")));
    expect(logged).toHaveLength(1);
    const audits = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.status_sent")));
    expect(audits).toHaveLength(1);
    expect(audits[0].entityId).toBe(orderId);
    expect((audits[0].metadata as { template?: string }).template).toBe("order_confirmed");
  });

  it("uses the configured template name and language instead of the defaults", async () => {
    process.env.WHATSAPP_TEMPLATE_ORDER_CONFIRMED = "serveos_confirmed_v2";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "ar";
    const { account } = await seedConfirmedWebOrder();
    // The default-named template being approved must not be picked up.
    await recordTemplateStatus(account.wabaId, {
      name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null,
    });
    await recordTemplateStatus(account.wabaId, {
      name: "serveos_confirmed_v2", language: "ar", event: "APPROVED", templateId: "2", reason: null,
    });
    const p = new FakeWhatsAppProvider();

    await drainWhatsappStatus(p);

    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].msg).toMatchObject({ kind: "template", name: "serveos_confirmed_v2", language: "ar" });
  });

  it("is skipped when the template exists but Meta has not approved it", async () => {
    const { tenantId, account } = await seedConfirmedWebOrder();
    await recordTemplateStatus(account.wabaId, {
      name: "order_confirmed", language: "en", event: "PENDING", templateId: "111", reason: null,
    });
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.skipReason).toBe("template_required");
  });

  it("stops using a template the moment Meta pauses it", async () => {
    const { account } = await seedConfirmedWebOrder();
    const base = { name: "order_confirmed", language: "en", templateId: "111", reason: null };
    await recordTemplateStatus(account.wabaId, { ...base, event: "APPROVED" });
    await recordTemplateStatus(account.wabaId, { ...base, event: "PAUSED" });
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
  });

  it("is skipped as feature_unavailable when the plan no longer includes WhatsApp", async () => {
    const { tenantId } = await seedConfirmedWebOrder({ lastInboundAgoMs: 60_000 });
    const [basic] = await db.select().from(plans).where(eq(plans.key, "basic"));
    await db.update(subscriptions).set({ planId: basic.id }).where(eq(subscriptions.tenantId, tenantId));
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.skipReason).toBe("feature_unavailable");
  });
});

describe("recordTemplateStatus", () => {
  it("keeps one row per account, template and language, and audits each change", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const base = { name: "order_ready", language: "en-US", templateId: "9", reason: null };

    await recordTemplateStatus(account.wabaId, { ...base, event: "PENDING" });
    await recordTemplateStatus(account.wabaId, { ...base, event: "APPROVED" });

    const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ accountId: account.id, name: "order_ready", language: "en_US", status: "approved" });

    const audits = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.template_status_changed")));
    expect(audits).toHaveLength(2);
    expect(audits[0].actorType).toBe("system");
  });

  it("ignores an update for a WhatsApp business account nobody has connected", async () => {
    await seedWhatsappContext();
    await expect(recordTemplateStatus("some-other-waba", {
      name: "order_ready", language: "en", event: "APPROVED", templateId: "9", reason: null,
    })).resolves.toBe(0);
  });
});

describe("concurrent drains", () => {
  it("send a queued message exactly once", async () => {
    await seedConfirmedWebOrder({ lastInboundAgoMs: 60_000 });
    const p = new FakeWhatsAppProvider();

    const results = await Promise.all([drainWhatsappStatus(p), drainWhatsappStatus(p), drainWhatsappStatus(p)]);

    expect(p.sent).toHaveLength(1);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
  });
});
