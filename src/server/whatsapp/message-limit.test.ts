import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { orders } from "@/server/ordering/schema";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { getUsage, incrementUsage } from "@/server/entitlements";
import { whatsappConversations, whatsappStatusQueue } from "./schema";
import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { drainWhatsappStatus } from "./status-worker";
import { seedWhatsappContext, inboundText, inboundTap } from "./test-helpers";

const WA = "201111111111";
// seedWhatsappContext trials Starter: 5000 messages a month, grace band to 5500.
const GRACE_LIMIT = 5500;

describe("the monthly WhatsApp message limit", () => {
  it("counts every message the bot sends", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await handleInbound(account, inboundText("menu"), p);
    expect(p.sent.length).toBeGreaterThan(0);
    expect((await getUsage(tenantId, "messages")).used).toBe(p.sent.length);
  });

  it("answers a NEW conversation with one link to the online store once the limit and grace band are used up", async () => {
    const { account, tenantId } = await seedWhatsappContext();
    await incrementUsage(tenantId, "messages", GRACE_LIMIT);
    const p = new FakeWhatsAppProvider();

    await handleInbound(account, inboundText("menu"), p);

    expect(p.sent).toHaveLength(1);
    const msg = p.sent[0].msg as { kind: string; body: string };
    expect(msg.kind).toBe("text");
    expect(msg.body).toMatch(/https?:\/\/wa-run-\d+\./);
    // The shopper is pointed at the storefront, not walked into the ordering bot.
    const [conv] = await withTenant(tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv.state).toBe("idle");
  });

  it("finishes an order already in progress when the limit is hit mid-conversation", async () => {
    const { account, tenantId, categoryId, productId } = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await handleInbound(account, inboundText("menu"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "start", "go"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "cat", categoryId), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "add", productId), p);

    await incrementUsage(tenantId, "messages", GRACE_LIMIT); // the cap is blown mid-checkout

    await handleInbound(account, await inboundTap(tenantId, WA, "checkout", "x"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "ful", "pickup"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "name", "profile"), p);
    await handleInbound(account, await inboundTap(tenantId, WA, "confirm", "yes"), p);

    const placed = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(placed).toHaveLength(1);
  });

  it("skips order-status messages as plan_message_limit once the limit and grace band are used up", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const [u] = await db.insert(users).values({ tenantId, name: "S", email: "s@limit.test", status: "active" }).returning();
    const shopper = "201012345678";
    await withTenant(tenantId, (tx) => tx.insert(whatsappConversations).values({
      tenantId, waId: shopper, state: "placed", cart: [], lastInboundAt: new Date(Date.now() - 60_000),
    }));
    const order = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: `+${shopper}`,
      channel: "whatsapp", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(tenantId, order.orderId, "confirmed", u.id);
    await incrementUsage(tenantId, "messages", GRACE_LIMIT);
    const p = new FakeWhatsAppProvider();

    const res = await drainWhatsappStatus(p);

    expect(res.skipped).toBe(1);
    expect(p.sent).toHaveLength(0);
    const [row] = await withTenant(tenantId, (tx) => tx.select().from(whatsappStatusQueue));
    expect(row.skipReason).toBe("plan_message_limit");
  });

  it("counts an order-status message that is sent", async () => {
    const { tenantId, branchId, productId } = await seedWhatsappContext();
    const [u] = await db.insert(users).values({ tenantId, name: "S", email: "s2@limit.test", status: "active" }).returning();
    const shopper = "201012345678";
    await withTenant(tenantId, (tx) => tx.insert(whatsappConversations).values({
      tenantId, waId: shopper, state: "placed", cart: [], lastInboundAt: new Date(Date.now() - 60_000),
    }));
    const order = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Ahmed", customerPhone: `+${shopper}`,
      channel: "whatsapp", lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    });
    await transitionStatus(tenantId, order.orderId, "confirmed", u.id);

    const res = await drainWhatsappStatus(new FakeWhatsAppProvider());

    expect(res.sent).toBe(1);
    expect((await getUsage(tenantId, "messages")).used).toBe(1);
  });
});
