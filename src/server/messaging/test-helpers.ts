import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { plans, subscriptions } from "@/server/subscription/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder } from "@/server/ordering/service";
import { whatsappTemplates } from "@/server/whatsapp/schema";
import { seedWhatsappContext } from "@/server/whatsapp/test-helpers";
import { updateMessagingSettings, type MessagingActor, type MessagingSettings } from "./settings";

let n = 0;

/**
 * A store with campaigns on, a connected WhatsApp number holding one approved
 * MARKETING template (`spring_offer`, two body variables) and one approved
 * UTILITY template, its clock in UTC so quiet hours are easy to reason about.
 */
export async function seedMarketingContext(settings: Partial<MessagingSettings> = {}, plan = "pro") {
  const ctx = await seedWhatsappContext();
  await db.update(tenants).set({ name: "Roma", timezone: "UTC", defaultLocale: "en", contactEmail: "hello@roma.test" })
    .where(eq(tenants.id, ctx.tenantId));
  if (plan !== "pro") {
    const [p] = await db.select().from(plans).where(eq(plans.key, plan));
    await db.update(subscriptions).set({ planId: p.id }).where(eq(subscriptions.tenantId, ctx.tenantId));
  }
  const [u] = await db.insert(users).values({ tenantId: ctx.tenantId, name: "Owner", email: `mk-${n++}@x.com`, status: "active" }).returning();
  const owner: MessagingActor = { tenantId: ctx.tenantId, userId: u.id, roleKeys: ["owner"], fingerprint: emptyFingerprint() };
  await updateMessagingSettings(owner, { marketingEnabled: true, ...settings });
  await withTenant(ctx.tenantId, (tx) => tx.insert(whatsappTemplates).values([
    { tenantId: ctx.tenantId, accountId: ctx.account.id, name: "spring_offer", language: "en", status: "approved",
      category: "marketing", bodyText: "Hi! {{1}} off at {{2}} this week.", statusAt: new Date() },
    { tenantId: ctx.tenantId, accountId: ctx.account.id, name: "order_confirmed", language: "en", status: "approved",
      category: "utility", bodyText: "Your order #{{1}} from {{2}} is confirmed.", statusAt: new Date() },
  ]));
  return { ...ctx, owner };
}

export type MarketingCtx = Awaited<ReturnType<typeof seedMarketingContext>>;

/** A web order from `phone`, ticking the offers box unless told otherwise. */
export async function buyer(ctx: MarketingCtx, phone: string, opts: { email?: string; optIn?: boolean } = {}) {
  return placeOrder(ctx.tenantId, {
    branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "C", customerPhone: phone,
    customerEmail: opts.email, marketingOptIn: opts.optIn ?? true,
    lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

/** `01011111111` → `201011111111`, the WhatsApp id an EG mobile resolves to. */
export const waOf = (phone: string) => `20${phone.slice(1)}`;
