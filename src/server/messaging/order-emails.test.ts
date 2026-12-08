import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { customers } from "@/server/customers/schema";
import { orders } from "@/server/ordering/schema";
import { notificationOutbox } from "@/server/notifications/schema";
import { drainOutbox } from "@/server/notifications/worker";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { seedWhatsappContext } from "@/server/whatsapp/test-helpers";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { auditEvents } from "@/server/audit/schema";
import { getMessagingSettings, updateMessagingSettings } from "./settings";
import { messagingSettings } from "./schema";

type Ctx = Awaited<ReturnType<typeof seedWhatsappContext>>;
let n = 0;
async function owner(tenantId: string) {
  const [u] = await db.insert(users).values({ tenantId, name: "O", email: `om-${n++}@x.com`, status: "active" }).returning();
  return u.id;
}
async function turnOn(ctx: Ctx, patch: Parameters<typeof updateMessagingSettings>[1] = { orderEmailsEnabled: true }) {
  const userId = await owner(ctx.tenantId);
  await updateMessagingSettings({ tenantId: ctx.tenantId, userId, roleKeys: ["owner"], fingerprint: emptyFingerprint() }, patch);
  return userId;
}
const order = (ctx: Ctx, over: Partial<Parameters<typeof placeOrder>[1]> = {}) => placeOrder(ctx.tenantId, {
  branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
  customerEmail: "mona@example.test", lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }], ...over,
});
const outbox = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(notificationOutbox).orderBy(notificationOutbox.createdAt));

describe("messaging settings", () => {
  it("defaults to everything off for a store that never saved them", async () => {
    const ctx = await seedWhatsappContext();
    expect(await getMessagingSettings(ctx.tenantId)).toMatchObject({
      orderEmailsEnabled: false, marketingEnabled: false, quietStartHour: 21, quietEndHour: 9, frequencyCapPerWeek: 2,
    });
  });

  it("is saved by an owner or manager and audited", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx, { orderEmailsEnabled: true, quietStartHour: 22 });
    expect(await getMessagingSettings(ctx.tenantId)).toMatchObject({ orderEmailsEnabled: true, quietStartHour: 22 });
    const events = await withTenant(ctx.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "messaging.settings_updated")));
    expect(events).toHaveLength(1);
  });

  it("is refused for staff", async () => {
    const ctx = await seedWhatsappContext();
    const userId = await owner(ctx.tenantId);
    await expect(updateMessagingSettings({ tenantId: ctx.tenantId, userId, roleKeys: ["staff"], fingerprint: emptyFingerprint() }, { marketingEnabled: true }))
      .rejects.toThrow(/marketing:manage/);
  });

  it("rejects quiet hours or caps out of range", async () => {
    const ctx = await seedWhatsappContext();
    await expect(turnOn(ctx, { quietStartHour: 24 })).rejects.toThrow();
    await expect(turnOn(ctx, { frequencyCapPerWeek: 0 })).rejects.toThrow();
  });

  it("is isolated per tenant and invisible outside withTenant (FORCE RLS)", async () => {
    const a = await seedWhatsappContext();
    const b = await seedWhatsappContext();
    await turnOn(a);
    expect(await withTenant(a.tenantId, (tx) => tx.select().from(messagingSettings))).toHaveLength(1);
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(messagingSettings))).toHaveLength(0);
    expect(await db.select().from(messagingSettings)).toHaveLength(0);
    expect((await getMessagingSettings(b.tenantId)).orderEmailsEnabled).toBe(false);
  });
});

describe("order emails", () => {
  it("queues nothing when the store has not turned them on — behaviour unchanged", async () => {
    const ctx = await seedWhatsappContext();
    const placed = await order(ctx);
    await transitionStatus(ctx.tenantId, placed.orderId, "confirmed", await owner(ctx.tenantId));
    expect(await outbox(ctx.tenantId)).toHaveLength(0);
  });

  it("queues a confirmation with the store's name and the tracking link when the order is placed", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    await db.update(tenants).set({ name: "Roma Pizza", defaultLocale: "en" }).where(eq(tenants.id, ctx.tenantId));
    const placed = await order(ctx);

    const rows = await outbox(ctx.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ toEmail: "mona@example.test", template: "order_update" });
    expect(rows[0].subject).toContain("Roma Pizza");
    expect(rows[0].subject).toContain(`#${placed.orderNumber}`);
    expect(rows[0].payload).toMatchObject({ event: "placed", locale: "en", storeName: "Roma Pizza", orderNumber: placed.orderNumber });
    expect(String(rows[0].payload.trackingUrl)).toMatch(new RegExp(`/order/${placed.statusToken}$`));
  });

  it("queues a status email for confirmed, ready and cancelled, and not for preparing", async () => {
    const ctx = await seedWhatsappContext();
    const userId = await turnOn(ctx);
    const placed = await order(ctx);
    await transitionStatus(ctx.tenantId, placed.orderId, "confirmed", userId);
    await transitionStatus(ctx.tenantId, placed.orderId, "preparing", userId);
    await transitionStatus(ctx.tenantId, placed.orderId, "ready", userId);
    await transitionStatus(ctx.tenantId, placed.orderId, "cancelled", userId, "out of dough");
    expect((await outbox(ctx.tenantId)).map((r) => r.payload.event)).toEqual(["placed", "confirmed", "ready", "cancelled"]);
  });

  it("writes Arabic copy for a store whose default locale is Arabic", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    await db.update(tenants).set({ name: "روما", defaultLocale: "ar" }).where(eq(tenants.id, ctx.tenantId));
    await order(ctx);
    const [row] = await outbox(ctx.tenantId);
    expect(row.payload.locale).toBe("ar");
    expect(row.subject).toMatch(/طلب/);
  });

  it("uses a signed-in customer's account email when none was typed", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    const [c] = await withTenant(ctx.tenantId, (tx) => tx.insert(customers).values({
      tenantId: ctx.tenantId, name: "Mona", email: "account@example.test", passwordHash: "x",
    }).returning());
    await order(ctx, { customerEmail: undefined, customerId: c.id });
    expect((await outbox(ctx.tenantId)).map((r) => r.toEmail)).toEqual(["account@example.test"]);
  });

  it("sends nothing for a customer who gave no email", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    await order(ctx, { customerEmail: undefined });
    expect(await outbox(ctx.tenantId)).toHaveLength(0);
  });

  it("never emails about a POS sale", async () => {
    const ctx = await seedWhatsappContext();
    const userId = await turnOn(ctx);
    const placed = await order(ctx, { channel: "pos", cashierUserId: userId, customerPhone: "+201112345678" });
    await transitionStatus(ctx.tenantId, placed.orderId, "confirmed", userId);
    expect(await outbox(ctx.tenantId)).toHaveLength(0);
  });

  it("keeps the address for a non-EG store that turned order emails on", async () => {
    const ctx = await seedWhatsappContext();
    await db.update(tenants).set({ country: "SA" }).where(eq(tenants.id, ctx.tenantId));
    await turnOn(ctx);
    const placed = await order(ctx, { customerPhone: "0512345678" });
    const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, placed.orderId)));
    expect(row.customerEmail).toBe("mona@example.test");
    expect(await outbox(ctx.tenantId)).toHaveLength(1);
  });

  it("is delivered by the existing outbox worker as a store-branded email with the tracking link", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    await db.update(tenants).set({ name: "Roma <Pizza>", defaultLocale: "en" }).where(eq(tenants.id, ctx.tenantId));
    const placed = await order(ctx);
    const provider = new FakeEmailProvider();
    expect(await drainOutbox(provider)).toEqual({ sent: 1, failed: 0 });
    const html = provider.sent[0].html;
    expect(html).toContain("Roma &lt;Pizza&gt;");
    expect(html).toContain(`/order/${placed.statusToken}`);
    expect(html).not.toContain("<Pizza>");
  });

  it("renders an Arabic email right-to-left", async () => {
    const ctx = await seedWhatsappContext();
    await turnOn(ctx);
    await db.update(tenants).set({ defaultLocale: "ar" }).where(eq(tenants.id, ctx.tenantId));
    await order(ctx);
    const provider = new FakeEmailProvider();
    await drainOutbox(provider);
    expect(provider.sent[0].html).toContain('dir="rtl"');
  });
});
