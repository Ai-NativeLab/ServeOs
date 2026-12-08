import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { orders } from "@/server/ordering/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { whatsappOptOuts } from "@/server/whatsapp/schema";
import { seedWhatsappContext } from "@/server/whatsapp/test-helpers";
import { updateMessagingSettings } from "./settings";
import { withdrawConsent } from "./consent";
import { resolveSegment, countSegment, parseSegment } from "./segments";

type Ctx = Awaited<ReturnType<typeof seedWhatsappContext>>;
let n = 0;
let staffId = "";

async function setup() {
  const ctx = await seedWhatsappContext();
  const [u] = await db.insert(users).values({ tenantId: ctx.tenantId, name: "O", email: `sg-${n++}@x.com`, status: "active" }).returning();
  staffId = u.id;
  await updateMessagingSettings({ tenantId: ctx.tenantId, userId: u.id, roleKeys: ["owner"], fingerprint: emptyFingerprint() }, { marketingEnabled: true });
  return ctx;
}
async function buy(ctx: Ctx, phone: string, opts: { optIn?: boolean; email?: string; productId?: string; complete?: boolean; cancel?: boolean; daysAgo?: number } = {}) {
  const placed = await placeOrder(ctx.tenantId, {
    branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "C", customerPhone: phone,
    customerEmail: opts.email, marketingOptIn: opts.optIn ?? false,
    lines: [{ productId: opts.productId ?? ctx.productId, quantity: 1, selectedOptionIds: [] }],
  });
  if (opts.complete) {
    for (const s of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(ctx.tenantId, placed.orderId, s, staffId);
  }
  if (opts.cancel) await transitionStatus(ctx.tenantId, placed.orderId, "cancelled", staffId, "x");
  if (opts.daysAgo) {
    await withTenant(ctx.tenantId, (tx) => tx.update(orders)
      .set({ placedAt: new Date(Date.now() - opts.daysAgo! * 86_400_000) }).where(eq(orders.id, placed.orderId)));
  }
  return placed;
}
const wa = (phone: string) => `20${phone.slice(1)}`;
const addresses = async (ctx: Ctx, ...args: Parameters<typeof resolveSegment> extends [string, ...infer R] ? R : never) =>
  (await resolveSegment(ctx.tenantId, ...args)).map((r) => r.address).sort();

describe("segments", () => {
  it("all opted-in: only customers who ticked the offers box on that channel", async () => {
    const ctx = await setup();
    await buy(ctx, "01011111111", { optIn: true, email: "a@x.test" });
    await buy(ctx, "01022222222", { optIn: false, email: "b@x.test" });
    await buy(ctx, "01033333333", { optIn: true });
    expect(await addresses(ctx, "whatsapp", { kind: "all" })).toEqual([wa("01011111111"), wa("01033333333")]);
    expect(await addresses(ctx, "email", { kind: "all" })).toEqual(["a@x.test"]);
    expect(await countSegment(ctx.tenantId, "whatsapp", { kind: "all" })).toBe(2);
  });

  it("never includes a withdrawn consent or a WhatsApp number that said stop", async () => {
    const ctx = await setup();
    await buy(ctx, "01011111111", { optIn: true, email: "a@x.test" });
    await buy(ctx, "01022222222", { optIn: true, email: "b@x.test" });
    await withTenant(ctx.tenantId, async (tx) => {
      await withdrawConsent(tx, ctx.tenantId, "email", "a@x.test", "email_link");
      await tx.insert(whatsappOptOuts).values({ tenantId: ctx.tenantId, waId: wa("01022222222") });
    });
    expect(await addresses(ctx, "email", { kind: "all" })).toEqual(["b@x.test"]);
    expect(await addresses(ctx, "whatsapp", { kind: "all" })).toEqual([wa("01011111111")]);
  });

  it("repeat buyers: two or more completed orders", async () => {
    const ctx = await setup();
    await buy(ctx, "01011111111", { optIn: true, complete: true });
    await buy(ctx, "01011111111", { complete: true });
    await buy(ctx, "01022222222", { optIn: true, complete: true });
    await buy(ctx, "01022222222", {}); // placed, not completed
    expect(await addresses(ctx, "whatsapp", { kind: "repeat" })).toEqual([wa("01011111111")]);
  });

  it("lapsed buyers: bought before, nothing in the last N days, cancelled orders ignored", async () => {
    const ctx = await setup();
    await buy(ctx, "01011111111", { optIn: true, daysAgo: 90 });
    await buy(ctx, "01022222222", { optIn: true, daysAgo: 90 });
    await buy(ctx, "01022222222", { daysAgo: 5 });
    await buy(ctx, "01033333333", { optIn: true, daysAgo: 90 });
    await buy(ctx, "01033333333", { cancel: true });
    expect(await addresses(ctx, "whatsapp", { kind: "lapsed", days: 60 })).toEqual([wa("01011111111"), wa("01033333333")]);
  });

  it("buyers of a product, and of a category", async () => {
    const ctx = await setup();
    const cat = await createCategory(ctx.tenantId, { nameEn: "Drinks", nameAr: "مشروبات" });
    const cola = await createProduct(ctx.tenantId, { categoryId: cat.id, nameEn: "Cola", nameAr: "كولا", basePrice: "10" });
    await updateProduct(ctx.tenantId, cola.id, { isPublished: true });
    await buy(ctx, "01011111111", { optIn: true, productId: cola.id });
    await buy(ctx, "01022222222", { optIn: true });
    await buy(ctx, "01033333333", { optIn: true, productId: cola.id, cancel: true });
    expect(await addresses(ctx, "whatsapp", { kind: "product", productId: cola.id })).toEqual([wa("01011111111")]);
    expect(await addresses(ctx, "whatsapp", { kind: "category", categoryId: cat.id })).toEqual([wa("01011111111")]);
    expect(await addresses(ctx, "whatsapp", { kind: "category", categoryId: ctx.categoryId })).toEqual([wa("01022222222")]);
  });

  it("is computed per tenant: another store's buyers and consents never appear", async () => {
    const a = await setup();
    const b = await setup();
    await buy(a, "01011111111", { optIn: true });
    await buy(b, "01022222222", { optIn: true });
    expect(await addresses(a, "whatsapp", { kind: "all" })).toEqual([wa("01011111111")]);
    expect(await addresses(b, "whatsapp", { kind: "all" })).toEqual([wa("01022222222")]);
  });
});

describe("parseSegment", () => {
  it("accepts the five kinds and refuses anything else", () => {
    expect(parseSegment({ kind: "all" })).toEqual({ kind: "all" });
    expect(parseSegment({ kind: "lapsed", days: "30" })).toEqual({ kind: "lapsed", days: 30 });
    expect(() => parseSegment({ kind: "lapsed", days: 0 })).toThrow();
    expect(() => parseSegment({ kind: "product", productId: "x" })).toThrow();
    expect(() => parseSegment({ kind: "everyone" })).toThrow();
  });
});
