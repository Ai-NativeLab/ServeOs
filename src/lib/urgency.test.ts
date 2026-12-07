import { describe, it, expect } from "vitest";
import { offerEndsByProduct, remaining } from "./urgency";
import type { PromotionRule } from "./promotion-rules";

// Conversion spec §6: a countdown only from a real offer's real end time.

const now = new Date("2026-12-07T10:00:00Z");
const ctx = { now, timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b" };
const rule = (over: Partial<PromotionRule>): PromotionRule => ({
  id: "r", nameEn: "R", nameAr: "", code: null, type: "percentage", value: "10", buyQuantity: null, getQuantity: null,
  productIds: null, getProductIds: null, branchIds: null, channels: ["web"], minSubtotal: null, startsAt: null,
  endsAt: null, schedule: null, status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null, ...over,
});
const inHours = (h: number) => new Date(now.getTime() + h * 3_600_000).toISOString();

describe("offerEndsByProduct", () => {
  it("uses only live automatic offers with a real end within 72 hours, earliest per product", () => {
    const rules = [
      rule({ id: "a", productIds: ["p1"], endsAt: inHours(5) }),
      rule({ id: "b", endsAt: inHours(10) }), // whole cart
      rule({ id: "c", productIds: ["p2"], endsAt: inHours(100) }), // too far
      rule({ id: "d", productIds: ["p2"] }), // no end: never a countdown
      rule({ id: "e", productIds: ["p3"], endsAt: inHours(1), code: "SECRET1" }), // a coupon
      rule({ id: "f", productIds: ["p3"], endsAt: inHours(2), status: "paused" }),
    ];
    expect(offerEndsByProduct(rules, ctx, ["p1", "p2", "p3"])).toEqual({ p1: inHours(5), p2: inHours(10), p3: inHours(10) });
    expect(offerEndsByProduct([rule({ productIds: ["p1"] })], ctx, ["p1"])).toEqual({});
    expect(offerEndsByProduct([], ctx, ["p1"])).toEqual({});
  });
});

describe("remaining", () => {
  it("counts down to the end and stops there", () => {
    expect(remaining(inHours(5.2), now)).toEqual({ hours: 5, minutes: 12, seconds: 0 });
    expect(remaining(inHours(-1), now)).toBeNull();
  });
});
