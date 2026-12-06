import { describe, it, expect, vi } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { whatsappConversations, whatsappOrderReceipts } from "./schema";

/**
 * placeOrder commits the order in its own transaction and THEN does follow-up
 * work (usage metering, a realtime broadcast). If that follow-up throws, the
 * order exists — and the chat must say so, not "we couldn't place your order".
 */
const publish = vi.hoisted(() => ({ fail: false }));
vi.mock("@/server/realtime/publish", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/realtime/publish")>()),
  publishTenantEvent: vi.fn(async () => {
    if (publish.fail) throw new Error("realtime is down");
  }),
}));

import { FakeWhatsAppProvider } from "./fake-provider";
import { handleInbound } from "./runner";
import { seedWhatsappContext, inboundText, inboundTap } from "./test-helpers";

const WA = "201111111111";

describe("runner: placeOrder fails AFTER the order is committed", () => {
  it("tells the customer the order is placed, and does not leave a second one waiting to happen", async () => {
    const ctx = await seedWhatsappContext();
    const p = new FakeWhatsAppProvider();
    await handleInbound(ctx.account, inboundText("menu"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "start", "go"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "cat", ctx.categoryId), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "add", ctx.productId), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "checkout", "x"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "ful", "pickup"), p);
    await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "name", "profile"), p);
    const before = p.sent.length;

    publish.fail = true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handleInbound(ctx.account, await inboundTap(ctx.tenantId, WA, "confirm", "yes"), p);
    } finally {
      publish.fail = false;
      errors.mockRestore();
    }

    const placed = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders));
    expect(placed).toHaveLength(1);

    const reply = p.sent.slice(before).map((s) => JSON.stringify(s.msg)).join("\n");
    expect(reply).toContain(`#${placed[0].orderNumber}`);
    expect(reply).not.toMatch(/couldn't place/i);

    const [conv] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappConversations));
    expect(conv).toMatchObject({ state: "placed", cart: [] });
    const receipts = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOrderReceipts));
    expect(receipts).toHaveLength(1);
    expect(receipts[0].orderId).toBe(placed[0].id);
  });
});
