import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { incrementUsage } from "@/server/entitlements";
import { whatsappAccounts, whatsappTemplates } from "@/server/whatsapp/schema";
import { syncTemplates } from "@/server/whatsapp/templates";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import { marketingCampaigns } from "./schema";
import {
  createCampaign, previewCampaign, scheduleCampaign, cancelCampaign, listCampaigns, listMarketingTemplates,
} from "./campaigns";
import { seedMarketingContext, buyer, type MarketingCtx } from "./test-helpers";

const emailInput = { name: "Spring", channel: "email" as const, segment: { kind: "all" }, emailSubject: "20% off", emailBody: "Hello!\nCome by <today>." };
const waInput = { name: "Spring WA", channel: "whatsapp" as const, segment: { kind: "all" }, templateName: "spring_offer", templateLanguage: "en", templateParams: ["20%", "Roma"] };
const actions = async (ctx: MarketingCtx, prefix = "marketing.campaign_") =>
  (await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action).filter((a) => a.startsWith(prefix));

describe("campaigns — writing one", () => {
  it("an owner creates a draft email campaign, audited", async () => {
    const ctx = await seedMarketingContext();
    const c = await createCampaign(ctx.owner, emailInput);
    expect(c).toMatchObject({ status: "draft", channel: "email", name: "Spring" });
    expect(await actions(ctx)).toEqual(["marketing.campaign_created"]);
    expect((await listCampaigns(ctx.tenantId)).map((x) => x.id)).toEqual([c.id]);
  });

  it("a manager may; staff may not", async () => {
    const ctx = await seedMarketingContext();
    await expect(createCampaign({ ...ctx.owner, roleKeys: ["manager"] }, emailInput)).resolves.toBeTruthy();
    await expect(createCampaign({ ...ctx.owner, roleKeys: ["staff"] }, emailInput)).rejects.toThrow(/marketing:manage/);
  });

  it("is refused while the store has campaigns off", async () => {
    const ctx = await seedMarketingContext({ marketingEnabled: false });
    await expect(createCampaign(ctx.owner, emailInput)).rejects.toThrow(/campaigns are off/i);
  });

  it("validates the content per channel", async () => {
    const ctx = await seedMarketingContext();
    await expect(createCampaign(ctx.owner, { ...emailInput, emailBody: "" })).rejects.toThrow();
    await expect(createCampaign(ctx.owner, { ...emailInput, segment: { kind: "nope" } })).rejects.toThrow();
    // A utility template cannot carry an offer.
    await expect(createCampaign(ctx.owner, { ...waInput, templateName: "order_confirmed", templateParams: ["1", "2"] })).rejects.toThrow(/approved marketing template/);
    // The template has two variables.
    await expect(createCampaign(ctx.owner, { ...waInput, templateParams: ["20%"] })).rejects.toThrow(/2 values/);
    await expect(createCampaign(ctx.owner, { ...waInput, templateParams: ["20%", "a\nb"] })).rejects.toThrow();
  });

  it("lists only the default number's APPROVED MARKETING templates", async () => {
    const ctx = await seedMarketingContext();
    await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappTemplates).values({
      tenantId: ctx.tenantId, accountId: ctx.account.id, name: "paused_offer", language: "en", status: "paused", category: "marketing", bodyText: "x",
    }));
    expect((await listMarketingTemplates(ctx.tenantId)).map((t) => [t.name, t.paramCount])).toEqual([["spring_offer", 2]]);
  });

  it("template sync records Meta's category and body text", async () => {
    const ctx = await seedMarketingContext();
    const p = new FakeWhatsAppProvider();
    p.templates.set(ctx.account.wabaId, [{ id: "9", name: "eid", language: "ar", status: "APPROVED", category: "MARKETING", bodyText: "عيد {{1}}" }]);
    const [account] = await db.select().from(whatsappAccounts).where(eq(whatsappAccounts.id, ctx.account.id));
    await syncTemplates(account, p);
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappTemplates).where(eq(whatsappTemplates.name, "eid")));
    expect(row).toMatchObject({ category: "marketing", bodyText: "عيد {{1}}", status: "approved" });
  });
});

describe("campaigns — preview", () => {
  it("shows the recipient count, the rendered email with its unsubscribe footer, and the allowance", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    await buyer(ctx, "01033333333", { email: "c@x.test", optIn: false });
    const c = await createCampaign(ctx.owner, emailInput);
    const p = await previewCampaign(ctx.tenantId, c.id);
    expect(p.recipients).toBe(2);
    expect(p.costWarning).toBeNull();
    expect(p.allowance).toEqual({ limit: 5000, used: 0, remaining: 5000 });
    expect(p.email?.subject).toBe("20% off");
    expect(p.email?.html).toContain("Roma");
    expect(p.email?.html).toContain("Come by &lt;today&gt;.");
    expect(p.email?.html).toMatch(/unsubscribe/i);
  });

  it("warns, for WhatsApp, that Meta bills each delivered marketing message", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    const c = await createCampaign(ctx.owner, waInput);
    const p = await previewCampaign(ctx.tenantId, c.id);
    expect(p.recipients).toBe(1);
    expect(p.costWarning).toMatch(/Meta bills your WhatsApp Business account/);
    expect(p.costWarning).toMatch(/1 marketing message/);
    expect(p.whatsapp?.body).toBe("Hi! 20% off at Roma this week.");
  });

  it("flags a send larger than the remaining monthly allowance", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    await buyer(ctx, "01022222222", { email: "b@x.test" });
    await incrementUsage(ctx.tenantId, "messages", 4999);
    const c = await createCampaign(ctx.owner, emailInput);
    expect((await previewCampaign(ctx.tenantId, c.id)).warnings.join(" ")).toMatch(/only 1 of 2/);
  });
});

describe("campaigns — send now, schedule, cancel", () => {
  it("send now schedules it for the next worker pass; scheduling sets the time; both audited", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const now = await createCampaign(ctx.owner, emailInput);
    const later = await createCampaign(ctx.owner, emailInput);
    const at = new Date(Date.now() + 86_400_000);
    await scheduleCampaign(ctx.owner, now.id);
    await scheduleCampaign(ctx.owner, later.id, { at });
    const rows = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingCampaigns));
    expect(rows.every((r) => r.status === "scheduled")).toBe(true);
    expect(rows.find((r) => r.id === later.id)?.scheduledFor?.toISOString()).toBe(at.toISOString());
    expect((await actions(ctx)).filter((a) => a === "marketing.campaign_scheduled")).toHaveLength(2);
  });

  it("is refused on a plan with no monthly messages", async () => {
    const ctx = await seedMarketingContext({}, "basic");
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const c = await createCampaign(ctx.owner, emailInput);
    await expect(scheduleCampaign(ctx.owner, c.id)).rejects.toThrow(/plan/i);
  });

  it("is refused with nobody to send to", async () => {
    const ctx = await seedMarketingContext();
    const c = await createCampaign(ctx.owner, emailInput);
    await expect(scheduleCampaign(ctx.owner, c.id)).rejects.toThrow(/no recipients/i);
  });

  it("a WhatsApp campaign is refused once its template is no longer approved", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111");
    const c = await createCampaign(ctx.owner, waInput);
    await withTenant(ctx.tenantId, (tx) => tx.update(whatsappTemplates).set({ status: "paused" }).where(eq(whatsappTemplates.name, "spring_offer")));
    await expect(scheduleCampaign(ctx.owner, c.id)).rejects.toThrow(/approved marketing template/);
  });

  it("cancel stops a scheduled campaign, audited; staff cannot", async () => {
    const ctx = await seedMarketingContext();
    await buyer(ctx, "01011111111", { email: "a@x.test" });
    const c = await createCampaign(ctx.owner, emailInput);
    await scheduleCampaign(ctx.owner, c.id, { at: new Date(Date.now() + 3_600_000) });
    await expect(cancelCampaign({ ...ctx.owner, roleKeys: ["staff"] }, c.id)).rejects.toThrow(/marketing:manage/);
    await cancelCampaign(ctx.owner, c.id);
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingCampaigns));
    expect(row.status).toBe("cancelled");
    expect(await actions(ctx)).toContain("marketing.campaign_cancelled");
  });

  it("campaigns are isolated per tenant (FORCE RLS)", async () => {
    const a = await seedMarketingContext();
    const b = await seedMarketingContext();
    const c = await createCampaign(a.owner, emailInput);
    expect(await listCampaigns(b.tenantId)).toEqual([]);
    expect(await db.select().from(marketingCampaigns)).toHaveLength(0);
    await expect(previewCampaign(b.tenantId, c.id)).rejects.toThrow(/not found/i);
  });
});
