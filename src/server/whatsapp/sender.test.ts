import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { whatsappAccounts, whatsappConversations, type WhatsappAccount } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { drainWhatsappStatus } from "./status-worker";
import { recordTemplateStatus } from "./templates";
import { setDefaultAccount } from "./linking";
import { offersOrderUpdates } from "./sender";
import { subscriptions } from "@/server/subscription/schema";
import { seedWhatsappContext, inboundText } from "./test-helpers";

const audit = {
  fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
};
const WA = "201012345678";

/** A store with TWO connected numbers on two business accounts: A (older) and B. */
async function seedTwoNumbers() {
  const ctx = await seedWhatsappContext();
  const [a] = await db.update(whatsappAccounts)
    .set({ wabaId: `waba-A-${ctx.tenantId.slice(0, 6)}`, linkedAt: new Date(Date.now() - 86_400_000) })
    .where(eq(whatsappAccounts.id, ctx.account.id)).returning();
  const [b] = await db.insert(whatsappAccounts).values({
    tenantId: ctx.tenantId, wabaId: `waba-B-${ctx.tenantId.slice(0, 6)}`, phoneNumberId: `pn-B-${ctx.tenantId.slice(0, 6)}`,
    displayPhoneNumber: "+20 11 0000 0002", tokenRef: "env://X", status: "active",
  }).returning();
  const [staff] = await db.insert(users).values({
    tenantId: ctx.tenantId, name: "S", email: `snd-${ctx.tenantId.slice(0, 6)}@x.com`, status: "active",
  }).returning();
  return { ...ctx, a, b, staffId: staff.id };
}
type Two = Awaited<ReturnType<typeof seedTwoNumbers>>;

const says = (account: WhatsappAccount, text: string, p: FakeWhatsAppProvider) =>
  handleInbound(account, { ...inboundText(text), waId: WA, timestamp: Math.floor(Date.now() / 1000) }, p);

async function webOrderConfirmed(s: Two) {
  const order = await placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    channel: "web", whatsappOptIn: true, lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
  await transitionStatus(s.tenantId, order.orderId, "confirmed", s.staffId);
  return order;
}

describe("which number a message leaves from, with two connected", () => {
  it("replies inside the 24h window from the number the customer messaged", async () => {
    const s = await seedTwoNumbers();
    const p = new FakeWhatsAppProvider();
    await says(s.b, "hello", p); // they wrote to B, the newer, non-default number
    await webOrderConfirmed(s);
    const before = p.sent.length;

    await drainWhatsappStatus(p);

    const [sent] = p.sent.slice(before);
    expect(sent.msg.kind).toBe("text");
    expect(sent.from).toBe(s.b.phoneNumberId);
  });

  it("answers a chat on the number it arrived on", async () => {
    const s = await seedTwoNumbers();
    const p = new FakeWhatsAppProvider();

    await says(s.b, "hello", p);

    expect(p.sent.map((m) => m.from)).toEqual([s.b.phoneNumberId]);
  });

  it("keeps a separate conversation per number for the same customer", async () => {
    const s = await seedTwoNumbers();
    const p = new FakeWhatsAppProvider();

    await says(s.a, "hello", p);
    await says(s.b, "hello", p);

    const rows = await withTenant(s.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(rows.map((r) => r.accountId).sort()).toEqual([s.a.id, s.b.id].sort());
  });

  it("adopts a conversation from before numbers were recorded, instead of starting a second one", async () => {
    const s = await seedTwoNumbers();
    await withTenant(s.tenantId, (tx) => tx.insert(whatsappConversations).values({
      tenantId: s.tenantId, waId: WA, state: "idle", cart: [], lastInboundAt: new Date(Date.now() - 3_600_000),
    }));

    await says(s.a, "hello", new FakeWhatsAppProvider());

    const rows = await withTenant(s.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(rows).toHaveLength(1);
    expect(rows[0].accountId).toBe(s.a.id);
  });

  it("sends a proactive template from the oldest number until the store chooses a default", async () => {
    const s = await seedTwoNumbers();
    for (const acct of [s.a, s.b]) {
      await recordTemplateStatus(acct.wabaId, { name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null });
    }
    await webOrderConfirmed(s);
    const p = new FakeWhatsAppProvider();

    await drainWhatsappStatus(p);

    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].msg.kind).toBe("template");
    expect(p.sent[0].from).toBe(s.a.phoneNumberId);
  });

  it("sends a proactive template from the number the store chose as its default", async () => {
    const s = await seedTwoNumbers();
    for (const acct of [s.a, s.b]) {
      await recordTemplateStatus(acct.wabaId, { name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null });
    }
    await setDefaultAccount(s.tenantId, s.b.id, audit);
    await webOrderConfirmed(s);
    const p = new FakeWhatsAppProvider();

    await drainWhatsappStatus(p);

    expect(p.sent[0].from).toBe(s.b.phoneNumberId);
  });

  it("uses the DEFAULT number's own template approval, not another number's", async () => {
    const s = await seedTwoNumbers();
    // Only B's business account has the template approved; A is the default.
    await recordTemplateStatus(s.b.wabaId, { name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null });
    await webOrderConfirmed(s);
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
  });

  it("falls back to the default number when the number the customer messaged has been disconnected", async () => {
    const s = await seedTwoNumbers();
    const p = new FakeWhatsAppProvider();
    await says(s.b, "hello", p);
    await webOrderConfirmed(s);
    await db.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.id, s.b.id));
    await recordTemplateStatus(s.a.wabaId, { name: "order_confirmed", language: "en", event: "APPROVED", templateId: "1", reason: null });
    const before = p.sent.length;

    await drainWhatsappStatus(p);

    // No open window on A, so it can only go as A's template.
    const [sent] = p.sent.slice(before);
    expect(sent).toMatchObject({ from: s.a.phoneNumberId, msg: { kind: "template" } });
  });
});

describe("setDefaultAccount", () => {
  it("moves the default, keeps exactly one, and audits it", async () => {
    const s = await seedTwoNumbers();

    await setDefaultAccount(s.tenantId, s.a.id, audit);
    await setDefaultAccount(s.tenantId, s.b.id, audit);

    const rows = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.tenantId, s.tenantId));
    expect(rows.filter((r) => r.isDefault).map((r) => r.id)).toEqual([s.b.id]);
    const audits = await withTenant(s.tenantId, (tx) =>
      tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.default_number_changed")));
    expect(audits).toHaveLength(2);
  });

  it("refuses a disconnected number and another store's number, changing nothing", async () => {
    const s = await seedTwoNumbers();
    const other = await seedTwoNumbers();
    await setDefaultAccount(s.tenantId, s.a.id, audit);
    await db.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.id, s.b.id));

    await setDefaultAccount(s.tenantId, s.b.id, audit);
    await setDefaultAccount(s.tenantId, other.a.id, audit);

    const rows = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.tenantId, s.tenantId));
    expect(rows.filter((r) => r.isDefault).map((r) => r.id)).toEqual([s.a.id]);
    expect((await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, other.a.id)))[0].isDefault).toBe(false);
  });
});

describe("offersOrderUpdates — whether checkout shows the opt-in box", () => {
  it("is true for a store on a WhatsApp plan with a connected number", async () => {
    const ctx = await seedWhatsappContext();
    expect(await offersOrderUpdates(ctx.tenantId)).toBe(true);
  });

  it("is false once the number is disconnected", async () => {
    const ctx = await seedWhatsappContext();
    await db.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.id, ctx.account.id));
    expect(await offersOrderUpdates(ctx.tenantId)).toBe(false);
  });

  it("is false — not an error — for a store with no plan at all", async () => {
    const ctx = await seedWhatsappContext();
    await db.delete(subscriptions).where(eq(subscriptions.tenantId, ctx.tenantId));
    expect(await offersOrderUpdates(ctx.tenantId)).toBe(false);
  });
});
