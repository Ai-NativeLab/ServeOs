import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { incrementUsage, usageRemaining } from "@/server/entitlements";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import { whatsappMessages, whatsappOptOuts, whatsappTemplates } from "@/server/whatsapp/schema";
import { marketingCampaigns, marketingConsents, marketingSends } from "./schema";
import { createCampaign, scheduleCampaign, cancelCampaign } from "./campaigns";
import { withdrawConsent } from "./consent";
import { drainCampaigns } from "./campaign-worker";
import { seedMarketingContext, buyer, waOf, type MarketingCtx } from "./test-helpers";

// Noon UTC: outside the default 21:00–09:00 quiet hours (the test store runs on UTC).
const NOON = new Date(Date.UTC(2026, 11, 8, 12, 0, 0));
const at = (h: number, m = 0, dayOffset = 0) => new Date(Date.UTC(2026, 11, 8 + dayOffset, h, m, 0));
const emailInput = { name: "Spring", channel: "email" as const, segment: { kind: "all" }, emailSubject: "20% off", emailBody: "Hello!" };
const waInput = { name: "Spring WA", channel: "whatsapp" as const, segment: { kind: "all" }, templateName: "spring_offer", templateLanguage: "en", templateParams: ["20%", "Roma"] };

function providers() {
  return { email: new FakeEmailProvider(), whatsapp: new FakeWhatsAppProvider() };
}
async function launch(ctx: MarketingCtx, input: typeof emailInput | typeof waInput, now = NOON) {
  const c = await createCampaign(ctx.owner, input);
  await scheduleCampaign(ctx.owner, c.id, { now });
  return c;
}
const sends = (ctx: MarketingCtx) => withTenant(ctx.tenantId, (tx) => tx.select().from(marketingSends).orderBy(marketingSends.address));
const campaign = async (ctx: MarketingCtx, id: string) =>
  (await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingCampaigns).where(eq(marketingCampaigns.id, id))))[0];

describe("campaign worker — sending", () => {
  it("sends an email campaign to every opted-in recipient, records each send, and completes", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    const c = await launch(ctx, emailInput);
    const p = providers();

    expect(await drainCampaigns(p, { now: NOON })).toMatchObject({ sent: 2, skipped: 0, failed: 0 });
    expect(p.email.sent.map((m) => m.to).sort()).toEqual(["a@x.test", "b@x.test"]);
    expect((await sends(ctx)).map((s) => [s.address, s.status, Boolean(s.providerMessageId)])).toEqual([
      ["a@x.test", "sent", true], ["b@x.test", "sent", true],
    ]);
    expect(await campaign(ctx, c.id)).toMatchObject({ status: "completed", recipientCount: 2 });
    const audit = (await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["marketing.campaign_started", "marketing.campaign_batch_sent", "marketing.campaign_completed"]));
  });

  it("every marketing email carries a one-click unsubscribe link and List-Unsubscribe headers", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await launch(ctx, emailInput);
    const p = providers();
    await drainCampaigns(p, { now: NOON });
    const [consent] = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingConsents).where(eq(marketingConsents.channel, "email")));
    const msg = p.email.sent[0];
    expect(msg.html).toContain(`/unsubscribe/${consent.unsubscribeToken}`);
    expect(msg.headers?.["List-Unsubscribe"]).toContain(`/unsubscribe/${consent.unsubscribeToken}`);
    expect(msg.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(msg.replyTo).toBe("hello@roma.test");
  });

  it("sends a WhatsApp campaign as the approved marketing template, logged for delivery tracking", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    await launch(ctx, waInput);
    const p = providers();
    expect(await drainCampaigns(p, { now: NOON })).toMatchObject({ sent: 1 });
    expect(p.whatsapp.sent).toEqual([{
      waId: waOf("01011111111"), from: ctx.account.phoneNumberId,
      msg: { kind: "template", name: "spring_offer", language: "en", bodyParams: ["20%", "Roma"] },
    }]);
    const [logged] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappMessages));
    expect(logged.payload).toMatchObject({ kind: "marketing" });
  });

  it("does nothing at all for stores without campaigns — existing behaviour unchanged", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const p = providers();
    expect(await drainCampaigns(p, { now: NOON })).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(p.email.sent).toHaveLength(0);
  });

  it("does not start a scheduled campaign before its time", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const c = await createCampaign(ctx.owner, emailInput);
    await scheduleCampaign(ctx.owner, c.id, { now: NOON, at: at(15) });
    const p = providers();
    await drainCampaigns(p, { now: at(14) });
    expect(p.email.sent).toHaveLength(0);
    await drainCampaigns(p, { now: at(15, 5) });
    expect(p.email.sent).toHaveLength(1);
  });
});

describe("campaign worker — the rules that are never broken", () => {
  it("never messages a customer without marketing consent on that channel", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "yes@x.test" });
    await buyer(ctx, "01022222222", { email: "no@x.test", optIn: false });
    await launch(ctx, emailInput);
    const p = providers();
    await drainCampaigns(p, { now: NOON });
    expect(p.email.sent.map((m) => m.to)).toEqual(["yes@x.test"]);
  });

  it("re-checks consent at send time: a withdrawal after scheduling is honoured", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    await launch(ctx, emailInput);
    const p = providers();
    // Materialise the recipients during quiet hours, so nothing goes out yet…
    await drainCampaigns(p, { now: at(22) });
    expect((await sends(ctx))).toHaveLength(2);
    // …then one customer unsubscribes before the morning.
    await withTenant(ctx.tenantId, (tx) => withdrawConsent(tx, ctx.tenantId, "email", "a@x.test", "email_link"));
    await drainCampaigns(p, { now: at(9, 30, 1) });
    expect(p.email.sent.map((m) => m.to)).toEqual(["b@x.test"]);
    expect((await sends(ctx)).find((s) => s.address === "a@x.test")).toMatchObject({ status: "skipped", skipReason: "no_consent" });
  });

  it("never messages a WhatsApp number that said STOP, even after it was queued", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    await buyer(ctx, "01022222222");
    await launch(ctx, waInput);
    const p = providers();
    await drainCampaigns(p, { now: at(22) }); // materialise in quiet hours
    await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappOptOuts).values({ tenantId: ctx.tenantId, waId: waOf("01011111111") }));
    await drainCampaigns(p, { now: at(10, 0, 1) });
    expect(p.whatsapp.sent.map((s) => s.waId)).toEqual([waOf("01022222222")]);
    expect((await sends(ctx)).find((s) => s.address === waOf("01011111111"))).toMatchObject({ status: "skipped", skipReason: "opted_out" });
  });

  it("never sends during quiet hours; the batch waits and goes when they end", async () => {
    const ctx = await seedMarketingContext({ quietStartHour: 21, quietEndHour: 9 });
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await launch(ctx, emailInput, at(20));
    const p = providers();
    for (const t of [at(21), at(23, 59), at(3, 0, 1), at(8, 59, 1)]) {
      await drainCampaigns(p, { now: t });
      expect(p.email.sent, `sent at ${t.toISOString()}`).toHaveLength(0);
    }
    expect((await sends(ctx))[0].status).toBe("queued");
    await drainCampaigns(p, { now: at(9, 0, 1) });
    expect(p.email.sent).toHaveLength(1);
  });

  it("respects quiet hours in the store's own time zone", async () => {
    const ctx = await seedMarketingContext();
    const { tenants } = await import("@/server/tenancy/schema");
    const { db } = await import("@/db/client");
    await db.update(tenants).set({ timezone: "Asia/Riyadh" }).where(eq(tenants.id, ctx.tenantId)); // UTC+3
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await launch(ctx, emailInput, at(17));
    const p = providers();
    await drainCampaigns(p, { now: at(19) }); // 22:00 in Riyadh
    expect(p.email.sent).toHaveLength(0);
    await drainCampaigns(p, { now: at(6, 0, 1) }); // 09:00 in Riyadh
    expect(p.email.sent).toHaveLength(1);
  });

  it("enforces the frequency cap per recipient across campaigns", async () => {
    const ctx = await seedMarketingContext({ frequencyCapPerWeek: 1 });
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const p = providers();
    await launch(ctx, emailInput);
    await drainCampaigns(p, { now: NOON });
    const second = await launch(ctx, { ...emailInput, name: "Again" }, at(13));
    await drainCampaigns(p, { now: at(13) });
    expect(p.email.sent).toHaveLength(1);
    const [s] = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingSends).where(eq(marketingSends.campaignId, second.id)));
    expect(s).toMatchObject({ status: "skipped", skipReason: "frequency_cap" });
    // Seven days later the cap has rolled over.
    const third = await launch(ctx, { ...emailInput, name: "Next week" }, at(12, 1, 7));
    await drainCampaigns(p, { now: at(12, 1, 7) });
    expect(p.email.sent).toHaveLength(2);
    expect(third).toBeTruthy();
  });

  it("never exceeds the plan's messages_per_month: the rest are skipped, and usage is metered", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    await buyer(ctx, "01033333333", { email: "c@x.test" });
    await incrementUsage(ctx.tenantId, "messages", 4998);
    await launch(ctx, emailInput);
    const p = providers();
    await drainCampaigns(p, { now: NOON });
    expect(p.email.sent).toHaveLength(2);
    expect((await sends(ctx)).filter((s) => s.skipReason === "plan_limit")).toHaveLength(1);
    expect(await usageRemaining(ctx.tenantId, "messages")).toEqual({ limit: 5000, used: 5000, remaining: 0 });
  });

  it("skips WhatsApp sends whose template was paused after scheduling, spending no allowance", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    await launch(ctx, waInput);
    await withTenant(ctx.tenantId, (tx) => tx.update(whatsappTemplates).set({ status: "paused" }).where(eq(whatsappTemplates.name, "spring_offer")));
    const p = providers();
    await drainCampaigns(p, { now: NOON });
    expect(p.whatsapp.sent).toHaveLength(0);
    expect((await sends(ctx))[0]).toMatchObject({ status: "skipped", skipReason: "template_unavailable" });
    expect((await usageRemaining(ctx.tenantId, "messages")).used).toBe(0);
  });

  it("a cancelled campaign sends nothing more", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const c = await launch(ctx, emailInput);
    const p = providers();
    await drainCampaigns(p, { now: at(22) }); // queued, waiting out quiet hours
    await cancelCampaign(ctx.owner, c.id);
    await drainCampaigns(p, { now: at(10, 0, 1) });
    expect(p.email.sent).toHaveLength(0);
    expect((await sends(ctx))[0]).toMatchObject({ status: "skipped", skipReason: "cancelled" });
  });

  it("retries a failed send and records the error", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await launch(ctx, emailInput);
    const p = providers();
    p.email.failNext = new Error("provider down");
    expect(await drainCampaigns(p, { now: NOON })).toMatchObject({ failed: 0, sent: 0 });
    const [s] = await sends(ctx);
    expect(s).toMatchObject({ status: "queued", attempts: 1, lastError: "provider down" });
    await drainCampaigns(p, { now: at(13) });
    expect(p.email.sent).toHaveLength(1);
  });

  it("only sends a campaign's rows within its own tenant", async () => {
    const a = await seedMarketingContext();
    const b = await seedMarketingContext();
    await buyer(a, "01011111111", { email: "a@x.test" });
    await buyer(b, "01011111111", { email: "b@x.test" });
    await launch(a, emailInput);
    const p = providers();
    await drainCampaigns(p, { now: NOON });
    expect(p.email.sent.map((m) => m.to)).toEqual(["a@x.test"]);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(marketingSends).where(and(eq(marketingSends.tenantId, b.tenantId))))).toHaveLength(0);
  });
});
