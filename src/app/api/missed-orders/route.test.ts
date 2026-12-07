import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createBranch } from "@/server/branches/service";
import { createCategory, createProduct, updateProduct } from "@/server/catalog/service";
import { missedOrders } from "@/server/missed-orders";
import { issueCheckoutToken } from "@/server/missed-orders/checkout-token";
import { POST } from "./route";

const HOST = "mo-api.serveos.localhost:3000";
/** The browser's checkout cookie, which the token is bound to (G6 review fix). */
const COOKIE = "test-browser-cookie-aaaaaaaaaaaaaaaa";

type Opts = { origin?: string | null; slugHeader?: string | null; host?: string; cookie?: string };
const post = (body: unknown, opts: Opts = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json", host: opts.host ?? HOST, cookie: `serveos_checkout=${opts.cookie ?? COOKIE}` };
  const origin = opts.origin === undefined ? `http://${HOST}` : opts.origin;
  if (origin) headers.origin = origin;
  const slug = opts.slugHeader === undefined ? "mo-api" : opts.slugHeader;
  if (slug) {
    headers["x-tenant-slug"] = slug;
    headers["x-surface"] = "storefront";
  }
  return POST(new NextRequest(`http://${HOST}/api/missed-orders`, {
    method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers,
  }));
};

async function setup(slug = "mo-api") {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const branch = await createBranch(t.id, { name: "Main" });
  const cat = await createCategory(t.id, { nameEn: "P", nameAr: "ب" });
  const pie = await createProduct(t.id, { nameEn: "Pie", nameAr: "فطيرة", basePrice: "10", categoryId: cat.id });
  await updateProduct(t.id, pie.id, { isPublished: true });
  const snap = (over: Record<string, unknown> = {}) => ({
    checkoutToken: issueCheckoutToken(t.id, COOKIE), branchId: branch.id, reason: "refused", reasonDetail: "area_address",
    customerName: "Mona", customerPhone: "01012345678", whatsappConsent: false,
    lines: [{ productId: pie.id, quantity: 1, selectedOptionIds: [] }],
    formValues: { fulfillmentType: "delivery" }, source: { locale: "en" }, ...over,
  });
  return { t, snap };
}
const rows = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(missedOrders));

describe("POST /api/missed-orders (G5, #228)", () => {
  it("keeps the checkout's snapshot, answers 204 whatever happens, and never takes a server reason from the page", async () => {
    const { t, snap } = await setup();
    expect((await post(snap())).status).toBe(204);
    expect((await post("not json")).status).toBe(204);
    expect((await post(snap({ customerPhone: "" }))).status).toBe(204);
    const r = await rows(t.id);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ reason: "abandoned", reasonDetail: "area_address", customerName: "Mona" });
  });

  it("keeps nothing for a token presented from another browser (G6 review fix)", async () => {
    const { t, snap } = await setup();
    expect((await post(snap(), { cookie: "a-different-browser-cookie-bbbbbbbbbbb" })).status).toBe(204);
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("keeps nothing without a same-site Origin", async () => {
    const { t, snap } = await setup();
    expect((await post(snap(), { origin: null })).status).toBe(204);
    expect((await post(snap(), { origin: "https://evil.example" })).status).toBe(204);
    expect((await post(snap(), { origin: "http://other-store.serveos.localhost:3000" })).status).toBe(204);
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("takes the store from the host only, never from the body", async () => {
    const { t, snap } = await setup();
    await post({ ...snap(), slug: "mo-api" }, { slugHeader: null });
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("requires this store's checkout token, so a session id cannot be chosen or replayed elsewhere", async () => {
    const { t, snap } = await setup();
    const { t: other } = await setup("mo-api-other");
    await post(snap({ checkoutToken: undefined, source: { sessionId: "victim" } }));
    await post(snap({ checkoutToken: issueCheckoutToken(other.id, COOKIE) }));
    await post(snap({ checkoutToken: "forged.1.sig" }));
    expect(await rows(t.id)).toHaveLength(0);
  });

  it("refuses an oversized body", async () => {
    const { t, snap } = await setup();
    await post(snap({ customerName: "x".repeat(20_000) }));
    expect(await rows(t.id)).toHaveLength(0);
  });
});
