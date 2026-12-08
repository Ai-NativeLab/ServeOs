import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { orders } from "@/server/ordering/schema";
import { emailEvents } from "@/server/notifications/schema";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import { whatsappMessages, whatsappOptOuts } from "@/server/whatsapp/schema";
import { marketingSends } from "./schema";
import { createCampaign, scheduleCampaign } from "./campaigns";
import { withdrawConsent } from "./consent";
import { drainCampaigns } from "./campaign-worker";
import { campaignResults } from "./results";
import { seedMarketingContext, buyer, waOf, type MarketingCtx } from "./test-helpers";

const DAY = 86_400_000;
// Yesterday at noon UTC by the real clock: the campaign must have gone out
// BEFORE the withdrawals and orders this test then records "now".
const NOON = (() => { const d = new Date(Date.now() - DAY); d.setUTCHours(12, 0, 0, 0); return d; })();

async function placedAt(ctx: MarketingCtx, orderId: string, when: Date) {
  await withTenant(ctx.tenantId, (tx) => tx.update(orders).set({ placedAt: when }).where(eq(orders.id, orderId)));
}
async function run(ctx: MarketingCtx, input: Parameters<typeof createCampaign>[1]) {
  const c = await createCampaign(ctx.owner, input);
  await scheduleCampaign(ctx.owner, c.id, { now: NOON });
  await drainCampaigns({ email: new FakeEmailProvider(), whatsapp: new FakeWhatsAppProvider() }, { now: NOON });
  const rows = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingSends).where(eq(marketingSends.campaignId, c.id)));
  return { c, byAddress: new Map(rows.map((r) => [r.address, r])) };
}

describe("campaign results", () => {
  it("email: sent, delivered, failed, skipped, opted out after, and orders within 7 days", async () => {
    const ctx = await seedMarketingContext({ frequencyCapPerWeek: 7 });
    const a = await buyer(ctx, "01011111111", { email: "a@x.test" });
    const b = await buyer(ctx, "01022222222", { email: "b@x.test" });
    const c3 = await buyer(ctx, "01033333333", { email: "c@x.test" });
    const d = await buyer(ctx, "01044444444", { email: "d@x.test" });
    // The orders they opted in on came before the campaign: never attributed.
    for (const o of [a, b, c3, d]) await placedAt(ctx, o.orderId, new Date(NOON.getTime() - 30 * DAY));
    await withTenant(ctx.tenantId, (tx) => withdrawConsent(tx, ctx.tenantId, "email", "d@x.test", "email_link")); // never sent

    const { c, byAddress } = await run(ctx, { name: "S", channel: "email", segment: { kind: "all" }, emailSubject: "Hi", emailBody: "Offer" });
    expect(byAddress.size).toBe(3);

    // Provider feedback: a delivered, b bounced.
    await db.insert(emailEvents).values([
      { provider: "resend", providerMessageId: byAddress.get("a@x.test")!.providerMessageId!, providerEventId: "e1", eventType: "delivered", raw: {} },
      { provider: "resend", providerMessageId: byAddress.get("b@x.test")!.providerMessageId!, providerEventId: "e2", eventType: "bounced", raw: {} },
    ]);
    // c unsubscribes after receiving it.
    await withTenant(ctx.tenantId, (tx) => withdrawConsent(tx, ctx.tenantId, "email", "c@x.test", "email_link"));
    // a orders twice: 2 days after (counted) and 9 days after (not).
    const o1 = await buyer(ctx, "01011111111", { optIn: false });
    const o2 = await buyer(ctx, "01011111111", { optIn: false });
    await placedAt(ctx, o1.orderId, new Date(NOON.getTime() + 2 * DAY));
    await placedAt(ctx, o2.orderId, new Date(NOON.getTime() + 9 * DAY));

    const r = await campaignResults(ctx.tenantId, c.id);
    expect(r).toMatchObject({
      recipients: 3, sent: 3, delivered: 1, failed: 1, optedOutAfter: 1,
      orders: { count: 1, revenue: o1.total.toFixed(2) },
    });
    expect(r.skipped).toEqual({});
  });

  it("WhatsApp: delivered and failed come from Meta's status callbacks, STOP after counts as opted out", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    await buyer(ctx, "01022222222");
    await buyer(ctx, "01033333333");
    const { c, byAddress } = await run(ctx, {
      name: "W", channel: "whatsapp", segment: { kind: "all" }, templateName: "spring_offer", templateLanguage: "en", templateParams: ["20%", "Roma"],
    });
    const set = (wa: string, status: string) => withTenant(ctx.tenantId, (tx) => tx.update(whatsappMessages)
      .set({ deliveryStatus: status }).where(eq(whatsappMessages.providerMessageId, byAddress.get(wa)!.providerMessageId!)));
    await set(waOf("01011111111"), "read");
    await set(waOf("01022222222"), "failed");
    await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappOptOuts).values({ tenantId: ctx.tenantId, waId: waOf("01033333333") }));

    expect(await campaignResults(ctx.tenantId, c.id)).toMatchObject({ sent: 3, delivered: 1, failed: 1, optedOutAfter: 1 });
  });

  it("counts skipped sends by reason", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    const { incrementUsage } = await import("@/server/entitlements");
    await incrementUsage(ctx.tenantId, "messages", 4999);
    const { c } = await run(ctx, { name: "S", channel: "email", segment: { kind: "all" }, emailSubject: "Hi", emailBody: "Offer" });
    expect(await campaignResults(ctx.tenantId, c.id)).toMatchObject({ sent: 1, skipped: { plan_limit: 1 } });
  });

  it("is per tenant", async () => {
    const a = await seedMarketingContext();
    const b = await seedMarketingContext();
    await buyer(a, "01011111111", { email: "a@x.test" });
    const { c } = await run(a, { name: "S", channel: "email", segment: { kind: "all" }, emailSubject: "Hi", emailBody: "Offer" });
    await expect(campaignResults(b.tenantId, c.id)).rejects.toThrow(/not found/i);
  });
});
