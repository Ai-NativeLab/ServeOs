import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { orderAttribution } from "./schema";
import { getOrderAttribution, relayContextFromRequest } from "./attribution";
import { seedTrackingStore, webOrder } from "./test-helpers";

const campaign = {
  utmSource: "facebook", utmMedium: "paid", utmCampaign: "ramadan-2026", utmTerm: null, utmContent: null,
  fbclid: "AbC_123", ttclid: null, gclid: null, referrer: "https://l.facebook.com/", landingPath: "/?utm_source=facebook",
  firstSeenAt: 1_760_000_000_000,
};
const relay = { clientIp: "41.33.1.2", userAgent: "Mozilla/5.0", fbp: "fb.1.1.2", ttp: "abc", eventSourceUrl: "https://s.serveos.tech/checkout" };

describe("order attribution", () => {
  it("is stored on a web order at placement, with its derived source", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("attr-web");
    const res = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    expect(await getOrderAttribution(tenant.id, res.orderId)).toMatchObject({
      source: "facebook", utmCampaign: "ramadan-2026", fbclid: "AbC_123", adConsent: true,
      firstSeenAt: new Date(1_760_000_000_000),
    });
  });

  it("keeps the first-party visitor id with or without advertising consent", async () => {
    const vid = "6abc82ca-4a3a-4391-98ba-0317a8471234";
    const { tenant, branch, pizza } = await seedTrackingStore("attr-visitor");
    const without = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: false, visitorId: vid } });
    const withC = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: null, adConsent: true, relay, visitorId: "not-a-uuid" } });
    expect(await getOrderAttribution(tenant.id, without.orderId)).toMatchObject({ visitorId: vid, adConsent: false });
    expect((await getOrderAttribution(tenant.id, withC.orderId))?.visitorId).toBeNull();
  });

  it("keeps the relay context only with advertising consent", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("attr-noconsent");
    const res = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: false, relay } });
    const [row] = await withTenant(tenant.id, (tx) => tx.select().from(orderAttribution));
    expect(row.orderId).toBe(res.orderId);
    expect(row).toMatchObject({ adConsent: false, clientIp: null, userAgent: null, fbp: null, ttp: null, eventSourceUrl: null });
    expect(row.utmCampaign).toBe("ramadan-2026");
  });

  it("records a direct visit as `direct`, and never shows the relay context to the dashboard", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("attr-direct");
    const res = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: null, adConsent: true, relay } });
    const view = await getOrderAttribution(tenant.id, res.orderId);
    expect(view?.source).toBe("direct");
    expect(Object.keys(view!)).not.toEqual(expect.arrayContaining(["clientIp"]));
    expect(JSON.stringify(view)).not.toContain("41.33.1.2");
  });

  it("re-sanitises what it is given and never writes a row for a POS order", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("attr-pos");
    await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id), channel: "pos",
      attribution: { data: campaign, adConsent: true, relay },
    });
    const dirty = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id),
      attribution: { data: { ...campaign, utmCampaign: "x".repeat(999), referrer: "javascript:1" } as typeof campaign, adConsent: false },
    });
    const rows = await withTenant(tenant.id, (tx) => tx.select().from(orderAttribution));
    expect(rows).toHaveLength(1);
    expect(rows[0].orderId).toBe(dirty.orderId);
    expect(rows[0].utmCampaign).toHaveLength(200);
    expect(rows[0].referrer).toBeNull();
  });

  it("is invisible outside its tenant (FORCE RLS)", async () => {
    const a = await seedTrackingStore("attr-rls-a");
    const b = await seedTrackingStore("attr-rls-b");
    const res = await placeOrder(a.tenant.id, { ...webOrder(a.branch.id, a.pizza.id), attribution: { data: campaign, adConsent: false } });
    expect(await withTenant(b.tenant.id, (tx) => tx.select().from(orderAttribution))).toHaveLength(0);
    expect(await db.select().from(orderAttribution)).toHaveLength(0);
    await expect(withTenant(b.tenant.id, (tx) => tx.insert(orderAttribution).values({ tenantId: a.tenant.id, orderId: res.orderId, source: "x" }))).rejects.toThrow();
  });
});

describe("relayContextFromRequest", () => {
  it("takes the first forwarded address, the store's own page and only cookie-shaped vendor ids", () => {
    expect(relayContextFromRequest({
      forwardedFor: "41.33.1.2, 10.0.0.1", realIp: null, userAgent: "UA", fbp: "fb.1.1700000000000.123", ttp: "bad value;",
      referer: "https://roma.serveos.tech/checkout?x=1#top", host: "roma.serveos.tech",
    })).toEqual({
      clientIp: "41.33.1.2", userAgent: "UA", fbp: "fb.1.1700000000000.123", ttp: null,
      eventSourceUrl: "https://roma.serveos.tech/checkout?x=1",
    });
  });
  it("falls back to the store's checkout URL when the referer is foreign or absent", () => {
    expect(relayContextFromRequest({ forwardedFor: "not-an-ip<", realIp: null, userAgent: null, fbp: undefined, ttp: undefined, referer: "https://evil.example/", host: "roma.serveos.tech" }))
      .toMatchObject({ clientIp: null, eventSourceUrl: "https://roma.serveos.tech/checkout" });
  });
});
