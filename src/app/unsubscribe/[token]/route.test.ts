import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { tenants } from "@/server/tenancy/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { placeOrder } from "@/server/ordering/service";
import { seedWhatsappContext } from "@/server/whatsapp/test-helpers";
import { updateMessagingSettings } from "@/server/messaging/settings";
import { marketingConsents } from "@/server/messaging/schema";
import { GET, POST } from "./route";

async function consentToken() {
  const ctx = await seedWhatsappContext();
  const [u] = await db.insert(users).values({ tenantId: ctx.tenantId, name: "O", email: `u-${Math.random()}@x.com`, status: "active" }).returning();
  await updateMessagingSettings({ tenantId: ctx.tenantId, userId: u.id, roleKeys: ["owner"], fingerprint: emptyFingerprint() }, { marketingEnabled: true });
  await placeOrder(ctx.tenantId, {
    branchId: ctx.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    customerEmail: "mona@example.test", marketingOptIn: true,
    lines: [{ productId: ctx.productId, quantity: 1, selectedOptionIds: [] }],
  });
  const [t] = await db.select().from(tenants).where(eq(tenants.id, ctx.tenantId));
  const [row] = await withTenant(ctx.tenantId, (tx) => tx.select().from(marketingConsents).where(eq(marketingConsents.channel, "email")));
  return { ctx, slug: t.slug, token: row.unsubscribeToken };
}
const req = (slug: string | null, token: string, method = "GET") =>
  new NextRequest(`http://shop.serveos.localhost/unsubscribe/${token}`, { method, headers: slug ? { "x-tenant-slug": slug } : {} });
const status = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(marketingConsents).where(eq(marketingConsents.channel, "email"))))[0].status;

describe("/unsubscribe/[token]", () => {
  it("GET unsubscribes in one click, with no login, and says so in English and Arabic", async () => {
    const { ctx, slug, token } = await consentToken();
    const res = await GET(req(slug, token), { params: Promise.resolve({ token }) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/unsubscribed/i);
    expect(html).toMatch(/إلغاء/);
    expect(await status(ctx.tenantId)).toBe("withdrawn");
  });

  it("POST is the RFC 8058 one-click path mail clients use", async () => {
    const { ctx, slug, token } = await consentToken();
    const res = await POST(req(slug, token, "POST"), { params: Promise.resolve({ token }) });
    expect(res.status).toBe(200);
    expect(await status(ctx.tenantId)).toBe("withdrawn");
  });

  it("answers 404 for an unknown token or off a storefront host, changing nothing", async () => {
    const { ctx, slug, token } = await consentToken();
    expect((await GET(req(slug, "nope"), { params: Promise.resolve({ token: "nope" }) })).status).toBe(404);
    expect((await GET(req(null, token), { params: Promise.resolve({ token }) })).status).toBe(404);
    expect(await status(ctx.tenantId)).toBe("granted");
  });
});
