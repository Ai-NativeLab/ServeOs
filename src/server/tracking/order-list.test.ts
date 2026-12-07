import { describe, it, expect } from "vitest";
import { placeOrder, listOrders } from "@/server/ordering/service";
import { getOrderSources, listOrderSources, parseSourceFilter } from "./attribution";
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

  it("accepts only a plain source word as a filter", () => {
    expect(parseSourceFilter(" Facebook ")).toBe("facebook");
    expect(parseSourceFilter("google.com")).toBe("google.com");
    expect(parseSourceFilter("x' or 1=1")).toBeNull();
    expect(parseSourceFilter("")).toBeNull();
  });
});
