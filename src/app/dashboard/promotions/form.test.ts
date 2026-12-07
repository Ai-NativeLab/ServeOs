import { describe, it, expect } from "vitest";
import { parsePromotionForm, toLocalInput, tzOffsetMinutes } from "./form";

const fd = (entries: [string, string][]) => {
  const f = new FormData();
  for (const [k, v] of entries) f.append(k, v);
  return f;
};

describe("parsePromotionForm", () => {
  it("reads a coupon with scope, channels and limits", () => {
    const input = parsePromotionForm(fd([
      ["nameEn", " Ten off "], ["code", "ten"], ["type", "percentage"], ["value", "10"],
      ["categoryIds", "c1"], ["channels", "web"], ["channels", "pos"], ["usageLimit", "100"], ["perCustomerLimit", "1"],
      ["minSubtotal", "200"],
    ]));
    expect(input).toMatchObject({
      nameEn: "Ten off", code: "ten", type: "percentage", value: "10", categoryIds: ["c1"],
      channels: ["web", "pos"], usageLimit: 100, perCustomerLimit: 1, minSubtotal: "200", status: "active",
    });
  });

  it("reads a happy-hour window and a store-local start time", () => {
    const input = parsePromotionForm(fd([
      ["nameEn", "Happy"], ["type", "percentage"], ["value", "20"],
      ["scheduleDays", "1"], ["scheduleDays", "2"], ["scheduleStart", "17:00"], ["scheduleEnd", "19:00"],
      ["startsAt", "2026-12-10T09:00"], ["tzOffsetMinutes", "120"],
    ]));
    expect(input.schedule).toEqual([{ days: [1, 2], start: "17:00", end: "19:00" }]);
    expect(input.startsAt?.toISOString()).toBe("2026-12-10T07:00:00.000Z");
  });

  it("reads the till's \"cashier may apply\" switch, off unless ticked (review #3)", () => {
    expect(parsePromotionForm(fd([["nameEn", "x"], ["code", "TILLCODE"], ["type", "fixed"], ["value", "5"]])).cashierMayApply).toBe(false);
    expect(parsePromotionForm(fd([["nameEn", "x"], ["code", "TILLCODE"], ["type", "fixed"], ["value", "5"], ["cashierMayApply", "on"]])).cashierMayApply).toBe(true);
  });

  it("leaves blanks as nothing", () => {
    const input = parsePromotionForm(fd([["nameEn", "x"], ["type", "fixed"], ["value", "5"]]));
    expect(input).toMatchObject({ code: null, schedule: null, startsAt: null, usageLimit: null, channels: [] });
  });
});

describe("timezone helpers", () => {
  it("round-trips a stored instant to the store's wall clock", () => {
    const at = new Date("2026-12-10T07:00:00Z");
    const off = tzOffsetMinutes("Africa/Cairo", at);
    expect(off).toBe(120);
    expect(toLocalInput(at, off)).toBe("2026-12-10T09:00");
  });
});
