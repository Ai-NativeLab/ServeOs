import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { orders } from "@/server/ordering/schema";
import { auditEvents } from "@/server/audit/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { whatsappStatusQueue, whatsappOptOuts, whatsappConversations } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { drainWhatsappStatus } from "./status-worker";
import { seedWhatsappContext, inboundText, inboundTap } from "./test-helpers";

type Ctx = Awaited<ReturnType<typeof seedWhatsappContext>>;
const PHONE = "01012345678";
const WA = "201012345678";

let n = 0;
async function staff(tenantId: string) {
  const [u] = await db.insert(users).values({ tenantId, name: "S", email: `consent-${n++}@x.com`, status: "active" }).returning();
  return u.id;
}
async function orderAndConfirm(ctx: Ctx, over: Partial<Parameters<typeof placeOrder>[1]> = {}) {
  const order = await placeOrder(ctx.tenantId, {
    branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: PHONE,
    channel: "web", lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }], ...over,
  });
  await transitionStatus(ctx.tenantId, order.orderId, "confirmed", await staff(ctx.tenantId));
  return order;
}
const queue = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
const say = (ctx: Ctx, text: string, p: FakeWhatsAppProvider) =>
  handleInbound(ctx.account, { ...inboundText(text), waId: WA, timestamp: Math.floor(Date.now() / 1000) }, p);

/**
 * Meta requires the customer's opt-in before a business-initiated message.
 * The opt-in is per ORDER and explicit; nothing is inferred from a phone
 * number merely being on file.
 */
describe("opt-in is required before any order update is queued", () => {
  it("queues nothing for a web order whose customer did not tick the box", async () => {
    const ctx = await seedWhatsappContext();
    const order = await orderAndConfirm(ctx);

    expect(await queue(ctx.tenantId)).toHaveLength(0);
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, order.orderId)));
    expect(row.whatsappOptIn).toBe(false);
  });

  it("queues the update for a web order whose customer opted in", async () => {
    const ctx = await seedWhatsappContext();
    await orderAndConfirm(ctx, { whatsappOptIn: true });

    expect((await queue(ctx.tenantId)).map((r) => r.waId)).toEqual([WA]);
  });

  it("treats an order placed in the WhatsApp chat as opted in for that order", async () => {
    const ctx = await seedWhatsappContext();
    const order = await orderAndConfirm(ctx, { channel: "whatsapp", customerPhone: `+${WA}` });

    expect(await queue(ctx.tenantId)).toHaveLength(1);
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, order.orderId)));
    expect(row.whatsappOptIn).toBe(true);
  });

  it("never opts a POS sale in — the till captures neither a phone nor consent", async () => {
    const ctx = await seedWhatsappContext();
    const order = await orderAndConfirm(ctx, { channel: "pos", customerPhone: "+201112345678", whatsappOptIn: true });

    expect(await queue(ctx.tenantId)).toHaveLength(0);
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, order.orderId)));
    expect(row.whatsappOptIn).toBe(false);
  });
});

describe("a customer who says stop", () => {
  it("is opted out for that store, told once, and gets no further order updates", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();

    await say(ctx, "STOP", p);

    expect(await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOptOuts))).toHaveLength(1);
    expect(p.sent).toHaveLength(1);
    expect(JSON.stringify(p.sent[0].msg)).toMatch(/won't (get|receive)/i);
    const audits = await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "whatsapp.opt_out_recorded")));
    expect(audits).toHaveLength(1);

    // Saying it again changes nothing and is not answered a second time.
    await say(ctx, "stop", p);
    expect(p.sent).toHaveLength(1);
    expect(await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOptOuts))).toHaveLength(1);

    // Even an order they opt in to afterwards is not announced.
    await orderAndConfirm(ctx, { whatsappOptIn: true });
    expect(await queue(ctx.tenantId)).toHaveLength(0);
  });

  it("understands the Arabic stop words too", async () => {
    for (const word of ["إيقاف", "ايقاف", "إلغاء الاشتراك"]) {
      const ctx = await seedWhatsappContext();
      await say(ctx, word, new FakeWhatsAppProvider());
      expect(await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOptOuts)), word).toHaveLength(1);
    }
  });

  it("drops an update that was already queued when they said stop", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await say(ctx, "hello", p); // opens the 24h window, so the update would otherwise go
    await orderAndConfirm(ctx, { whatsappOptIn: true });
    await say(ctx, "stop", p);
    const before = p.sent.length;

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(before);
    expect((await queue(ctx.tenantId))[0]).toMatchObject({ status: "skipped", skipReason: "opted_out" });
  });

  it("clears an order in progress, like cancel did", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await say(ctx, "menu", p);
    await handleInbound(ctx.account, { ...(await inboundTap(ctx.tenantId, WA, "start", "go")), timestamp: Math.floor(Date.now() / 1000) }, p);

    await say(ctx, "stop", p);

    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv).toMatchObject({ state: "idle", cart: [] });
  });

  it("is only opted out of the store they told, not of another store", async () => {
    const a = await seedWhatsappContext();
    const b = await seedWhatsappContext();
    await say(a, "stop", new FakeWhatsAppProvider());

    await orderAndConfirm(b, { whatsappOptIn: true });

    expect(await queue(b.tenantId)).toHaveLength(1);
  });

  it("gets updates again after saying start", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await say(ctx, "stop", p);

    await say(ctx, "start", p);

    expect(await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOptOuts))).toHaveLength(0);
    expect(p.sent.map((s) => JSON.stringify(s.msg)).join("\n")).toMatch(/back on/i);
    await orderAndConfirm(ctx, { whatsappOptIn: true });
    expect(await queue(ctx.tenantId)).toHaveLength(1);
  });
});
