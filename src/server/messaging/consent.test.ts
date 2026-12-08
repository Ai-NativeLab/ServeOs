import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder } from "@/server/ordering/service";
import { whatsappAccounts, whatsappOptOuts } from "@/server/whatsapp/schema";
import { handleInbound } from "@/server/whatsapp/runner";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import { seedWhatsappContext, inboundText } from "@/server/whatsapp/test-helpers";
import { updateMessagingSettings } from "./settings";
import { consentCounts, unsubscribeByToken } from "./consent";
import { marketingConsents } from "./schema";

type Ctx = Awaited<ReturnType<typeof seedWhatsappContext>>;
const PHONE = "01012345678";
const WA = "201012345678";
let n = 0;

async function marketingOn(ctx: Ctx, on = true) {
  const [u] = await db.insert(users).values({ tenantId: ctx.tenantId, name: "O", email: `mc-${n++}@x.com`, status: "active" }).returning();
  await updateMessagingSettings({ tenantId: ctx.tenantId, userId: u.id, roleKeys: ["owner"], fingerprint: emptyFingerprint() }, { marketingEnabled: on });
}
const order = (ctx: Ctx, over: Partial<Parameters<typeof placeOrder>[1]> = {}) => placeOrder(ctx.tenantId, {
  branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: PHONE,
  customerEmail: "Mona@Example.test", lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }], ...over,
});
const consents = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(marketingConsents).orderBy(marketingConsents.channel));

describe("marketing consent at checkout", () => {
  it("records nothing when the box was not ticked — consent is never inferred", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { whatsappOptIn: true });
    expect(await consents(ctx.tenantId)).toHaveLength(0);
  });

  it("records one row per channel with time, channel, wording, locale and the order", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await db.update(tenants).set({ name: "Roma" }).where(eq(tenants.id, ctx.tenantId));
    const before = Date.now();
    const placed = await order(ctx, { marketingOptIn: true });

    const rows = await consents(ctx.tenantId);
    expect(rows.map((r) => [r.channel, r.address])).toEqual([["email", "mona@example.test"], ["whatsapp", WA]]);
    for (const r of rows) {
      expect(r).toMatchObject({ status: "granted", source: "checkout", orderId: placed.orderId, locale: "en+ar" });
      expect(r.wording).toContain("Send me offers from Roma by WhatsApp or email");
      expect(r.wording).toContain("عروض Roma");
      expect(r.grantedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(r.unsubscribeToken.length).toBeGreaterThanOrEqual(32);
    }
    const audit = await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "marketing.consent_granted")));
    expect(audit).toHaveLength(2);
  });

  it("records only email, with email-only wording, when the store has no WhatsApp number", async () => {
    const ctx = await seedWhatsappContext();
    await db.update(whatsappAccounts).set({ status: "disconnected" }).where(eq(whatsappAccounts.tenantId, ctx.tenantId));
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true });
    const rows = await consents(ctx.tenantId);
    expect(rows.map((r) => r.channel)).toEqual(["email"]);
    expect(rows[0].wording).toContain("by email");
    expect(rows[0].wording).not.toContain("WhatsApp");
  });

  it("records only WhatsApp when no email was given", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true, customerEmail: undefined });
    expect((await consents(ctx.tenantId)).map((r) => r.channel)).toEqual(["whatsapp"]);
  });

  it("ignores the box when the store has not turned campaigns on", async () => {
    const ctx = await seedWhatsappContext();
    await order(ctx, { marketingOptIn: true });
    expect(await consents(ctx.tenantId)).toHaveLength(0);
  });

  it("never records consent for a POS sale", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    const [u] = await db.insert(users).values({ tenantId: ctx.tenantId, name: "C", email: `mc-${n++}@x.com`, status: "active" }).returning();
    await order(ctx, { channel: "pos", cashierUserId: u.id, customerPhone: "+201112345678", marketingOptIn: true });
    expect(await consents(ctx.tenantId)).toHaveLength(0);
  });

  it("a later grant refreshes the same row instead of duplicating it", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true });
    const second = await order(ctx, { marketingOptIn: true });
    const rows = await consents(ctx.tenantId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.orderId === second.orderId)).toBe(true);
  });

  it("is isolated per tenant and invisible outside withTenant (FORCE RLS)", async () => {
    const a = await seedWhatsappContext();
    const b = await seedWhatsappContext();
    await marketingOn(a);
    await order(a, { marketingOptIn: true });
    expect(await consents(a.tenantId)).toHaveLength(2);
    expect(await consents(b.tenantId)).toHaveLength(0);
    expect(await db.select().from(marketingConsents)).toHaveLength(0);
  });
});

describe("withdrawing marketing consent", () => {
  it("the unsubscribe link withdraws email marketing in one step, no login, and is audited", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true });
    const [email] = (await consents(ctx.tenantId)).filter((r) => r.channel === "email");

    expect(await unsubscribeByToken(ctx.tenantId, email.unsubscribeToken)).toEqual({ status: "unsubscribed", channel: "email" });
    const after = await consents(ctx.tenantId);
    expect(after.find((r) => r.channel === "email")).toMatchObject({ status: "withdrawn", withdrawnVia: "email_link" });
    // Only the channel it was sent on: WhatsApp marketing is a separate consent.
    expect(after.find((r) => r.channel === "whatsapp")?.status).toBe("granted");
    const audit = await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "marketing.consent_withdrawn")));
    expect(audit).toHaveLength(1);
    // A second click is harmless.
    expect(await unsubscribeByToken(ctx.tenantId, email.unsubscribeToken)).toEqual({ status: "already", channel: "email" });
  });

  it("an unknown token, or one from another store, changes nothing", async () => {
    const a = await seedWhatsappContext();
    const b = await seedWhatsappContext();
    await marketingOn(a);
    await order(a, { marketingOptIn: true });
    const [email] = await consents(a.tenantId);
    expect(await unsubscribeByToken(b.tenantId, email.unsubscribeToken)).toEqual({ status: "unknown" });
    expect(await unsubscribeByToken(a.tenantId, "nope")).toEqual({ status: "unknown" });
    expect((await consents(a.tenantId)).every((r) => r.status === "granted")).toBe(true);
  });

  it("STOP on WhatsApp withdraws WhatsApp marketing through the existing opt-out, and START does not restore it", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true });
    const p = new FakeWhatsAppProvider();
    const say = (text: string) => handleInbound(ctx.account, { ...inboundText(text), waId: WA, timestamp: Math.floor(Date.now() / 1000) }, p);

    await say("STOP");
    const optOut = await withTenant(ctx.tenantId, (tx) => tx.select().from(whatsappOptOuts).where(and(eq(whatsappOptOuts.tenantId, ctx.tenantId), eq(whatsappOptOuts.waId, WA))));
    expect(optOut).toHaveLength(1);
    expect((await consents(ctx.tenantId)).find((r) => r.channel === "whatsapp")).toMatchObject({ status: "withdrawn", withdrawnVia: "whatsapp_stop" });
    // Email marketing is a different consent and stays.
    expect((await consents(ctx.tenantId)).find((r) => r.channel === "email")?.status).toBe("granted");

    await say("START");
    expect((await consents(ctx.tenantId)).find((r) => r.channel === "whatsapp")?.status).toBe("withdrawn");
  });
});

describe("opted-in counts", () => {
  it("counts granted consents per channel, leaving out WhatsApp numbers that said stop", async () => {
    const ctx = await seedWhatsappContext();
    await marketingOn(ctx);
    await order(ctx, { marketingOptIn: true });
    await order(ctx, { marketingOptIn: true, customerPhone: "01099999999", customerEmail: "b@example.test" });
    expect(await consentCounts(ctx.tenantId)).toEqual({ email: 2, whatsapp: 2 });

    await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappOptOuts).values({ tenantId: ctx.tenantId, waId: WA }));
    expect(await consentCounts(ctx.tenantId)).toEqual({ email: 2, whatsapp: 1 });
  });
});
