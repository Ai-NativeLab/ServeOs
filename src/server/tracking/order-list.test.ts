import { describe, it, expect } from "vitest";
import { placeOrder, listOrders } from "@/server/ordering/service";
import { getOrderSources, listOrderSources, parseSourceFilter } from "./attribution";
import { deriveSource, sanitizeAttribution } from "@/lib/tracking/attribution";
import { seedTrackingStore, webOrder } from "./test-helpers";

const attr = (utmSource: string | null) => ({
  data: utmSource ? { utmSource, utmMedium: null, utmCampaign: "c", utmTerm: null, utmContent: null, fbclid: null, ttclid: null, gclid: null, referrer: null, landingPath: "/", firstSeenAt: null } : null,
  adConsent: false,
});

describe("orders by source", () => {
  it("filters the orders list to one source and reports each order's source", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("src-list");
    const fb1 = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr("facebook") });
    const tt = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr("TikTok") });
    const fb2 = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr("facebook") });
    const direct = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr(null) });
    const pos = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), channel: "pos" });

    expect((await listOrders(tenant.id, { source: "facebook" })).map((o) => o.id).sort()).toEqual([fb1.orderId, fb2.orderId].sort());
    expect((await listOrders(tenant.id, { source: "direct" })).map((o) => o.id)).toEqual([direct.orderId]);
    expect(await listOrders(tenant.id, {})).toHaveLength(5);

    const sources = await getOrderSources(tenant.id, [fb1.orderId, tt.orderId, pos.orderId]);
    expect(sources.get(fb1.orderId)).toBe("facebook");
    expect(sources.get(tt.orderId)).toBe("tiktok");
    expect(sources.has(pos.orderId)).toBe(false);

    expect(await listOrderSources(tenant.id)).toEqual([
      { source: "facebook", orders: 2 }, { source: "direct", orders: 1 }, { source: "tiktok", orders: 1 },
    ]);
  });

  it("normalises a filter the way sources are stored, and ignores an empty one", () => {
    expect(parseSourceFilter(" Facebook ")).toBe("facebook");
    expect(parseSourceFilter("google.com")).toBe("google.com");
    expect(parseSourceFilter("")).toBeNull();
    expect(parseSourceFilter("   ")).toBeNull();
    expect(parseSourceFilter("x".repeat(51))).toBeNull();
    expect(parseSourceFilter("a\u0000b")).toBeNull();
  });

  it("accepts every source deriveSource can produce: spaces, Arabic, punctuation, a 50-character cut", () => {
    const utm = (utmSource: string) => sanitizeAttribution({ utmSource, landingPath: "/" });
    for (const raw of ["Summer Sale", "حملة رمضان", "x' or 1=1", "News-Letter_2026 (Dec)", `${"a".repeat(49)} tail`, "  Insta  "]) {
      const source = deriveSource(utm(raw));
      expect(parseSourceFilter(source)).toBe(source);
    }
    expect(deriveSource(utm("Summer Sale"))).toBe("summer sale");
  });

  it("filters to a source with a space (utm_source=Summer Sale) and treats quotes as data", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("src-space");
    const summer = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr("Summer Sale") });
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: attr("facebook") });
    const filter = parseSourceFilter(new URLSearchParams("source=Summer+Sale").get("source"));
    expect((await listOrders(tenant.id, { source: filter ?? undefined })).map((o) => o.id)).toEqual([summer.orderId]);
    expect(await listOrders(tenant.id, { source: parseSourceFilter("x' or 1=1") ?? undefined })).toHaveLength(0);
  });
});
