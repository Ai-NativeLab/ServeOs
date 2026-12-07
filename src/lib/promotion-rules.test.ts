import { describe, it, expect } from "vitest";
import { normalizeCouponCode, ruleUnavailability, withinSchedule, type PromotionRule } from "./promotion-rules";

const base: PromotionRule = {
  id: "p1", nameEn: "P", nameAr: "ع", code: null, type: "percentage", value: "10",
  buyQuantity: null, getQuantity: null, productIds: null, getProductIds: null, branchIds: null,
  channels: ["web", "whatsapp", "pos"], minSubtotal: null, startsAt: null, endsAt: null, schedule: null,
  status: "active", usageLimit: null, usageCount: 0, perCustomerLimit: null,
};
const ctx = { now: new Date("2026-12-07T10:00:00Z"), timeZone: "Africa/Cairo", channel: "web" as const, branchId: "b1" };

describe("normalizeCouponCode", () => {
  it("is case-insensitive and trims", () => {
    expect(normalizeCouponCode("  summer10 ")).toBe("SUMMER10");
  });
});

describe("ruleUnavailability", () => {
  it("accepts an active, unrestricted rule", () => {
    expect(ruleUnavailability(base, ctx)).toBeNull();
  });
  it("names each reason a rule cannot apply", () => {
    expect(ruleUnavailability({ ...base, status: "paused" }, ctx)).toBe("paused");
    expect(ruleUnavailability({ ...base, startsAt: "2026-12-08T00:00:00Z" }, ctx)).toBe("not_started");
    expect(ruleUnavailability({ ...base, endsAt: "2026-12-07T10:00:00Z" }, ctx)).toBe("expired");
    expect(ruleUnavailability({ ...base, channels: ["pos"] }, ctx)).toBe("wrong_channel");
    expect(ruleUnavailability({ ...base, branchIds: ["b2"] }, ctx)).toBe("wrong_branch");
    expect(ruleUnavailability({ ...base, usageLimit: 3, usageCount: 3 }, ctx)).toBe("exhausted");
  });
  it("treats the end of the window as exclusive and the start as inclusive", () => {
    expect(ruleUnavailability({ ...base, startsAt: "2026-12-07T10:00:00Z" }, ctx)).toBeNull();
  });
});

describe("withinSchedule (tenant timezone)", () => {
  // 2026-12-07 is a Monday. 10:00Z is 12:00 in Cairo (UTC+2).
  const monday = [1];
  it("uses the tenant's wall clock, not UTC", () => {
    expect(withinSchedule([{ days: monday, start: "12:00", end: "13:00" }], ctx.now, "Africa/Cairo")).toBe(true);
    expect(withinSchedule([{ days: monday, start: "10:00", end: "11:00" }], ctx.now, "Africa/Cairo")).toBe(false);
  });
  it("excludes the end minute", () => {
    expect(withinSchedule([{ days: monday, start: "11:00", end: "12:00" }], ctx.now, "Africa/Cairo")).toBe(false);
  });
  it("respects the weekday", () => {
    expect(withinSchedule([{ days: [2], start: "00:00", end: "23:59" }], ctx.now, "Africa/Cairo")).toBe(false);
  });
  it("a window spanning midnight covers the early hours of the next day", () => {
    const tuesday0130 = new Date("2026-12-07T23:30:00Z"); // 01:30 Tuesday in Cairo
    expect(withinSchedule([{ days: monday, start: "22:00", end: "02:00" }], tuesday0130, "Africa/Cairo")).toBe(true);
    expect(withinSchedule([{ days: [2], start: "22:00", end: "02:00" }], tuesday0130, "Africa/Cairo")).toBe(false);
  });
  it("no schedule means always", () => {
    expect(withinSchedule(null, ctx.now, "Africa/Cairo")).toBe(true);
  });
});
