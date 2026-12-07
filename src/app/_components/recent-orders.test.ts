import { describe, it, expect } from "vitest";
import { pruneRecentOrders, recentOrderStatusKey, type RecentOrder } from "./recent-orders";

const now = new Date("2026-07-07T12:00:00Z");
const entry = (over: Partial<RecentOrder>): RecentOrder => ({
  token: "t", orderNumber: 1, placedAt: "2026-07-07T11:00:00Z", ...over,
});

describe("pruneRecentOrders", () => {
  it("drops terminal statuses", () => {
    const list = [entry({ status: "completed" }), entry({ token: "u", status: "pending" })];
    expect(pruneRecentOrders(list, now).map((e) => e.token)).toEqual(["u"]);
  });
  it("drops entries older than 24h", () => {
    const list = [entry({ placedAt: "2026-07-06T11:00:00Z" }), entry({ token: "u" })];
    expect(pruneRecentOrders(list, now).map((e) => e.token)).toEqual(["u"]);
  });
  it("keeps at most the 3 newest", () => {
    const list = [1, 2, 3, 4].map((n) =>
      entry({ token: `t${n}`, orderNumber: n, placedAt: `2026-07-07T0${n}:00:00Z` }));
    expect(pruneRecentOrders(list, now).map((e) => e.orderNumber)).toEqual([4, 3, 2]);
  });
});

describe("recentOrderStatusKey", () => {
  it("shows a shipped order that has left the store as 'Shipped'", () => {
    expect(recentOrderStatusKey(entry({ status: "out_for_delivery", fulfillmentType: "shipping" }))).toBe("status.shipped");
  });
  it("keeps 'Out for delivery' for a delivery, and for an entry remembered before fulfilment was stored", () => {
    expect(recentOrderStatusKey(entry({ status: "out_for_delivery", fulfillmentType: "delivery" }))).toBe("status.out_for_delivery");
    expect(recentOrderStatusKey(entry({ status: "out_for_delivery" }))).toBe("status.out_for_delivery");
  });
  it("has no key without a known status", () => {
    expect(recentOrderStatusKey(entry({}))).toBeNull();
    expect(recentOrderStatusKey(entry({ status: "mystery" }))).toBeNull();
  });
});


describe("recent orders — courier end states (S6)", () => {
  it("drop delivered and returned orders like completed ones, keep in-flight courier states", () => {
    const list = [entry({ token: "d", status: "delivered" }), entry({ token: "r", status: "returned" }), entry({ token: "i", status: "in_delivery" })];
    expect(pruneRecentOrders(list, now).map((o) => o.token)).toEqual(["i"]);
  });
});
