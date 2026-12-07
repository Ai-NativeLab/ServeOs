import { describe, it, expect } from "vitest";
import { parsePromotionForm, toLocalInput, toZonedInput, tzOffsetMinutes } from "./form";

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

describe("store time across Egypt's daylight-saving change (review #7)", () => {
  // Cairo is UTC+2 in winter and UTC+3 in summer (last Friday of April to
  // last Thursday of October). The form is filled in December; the offer
  // starts in July. The offset that applies is July's, not today's.
  it("reads a summer date entered in winter at the summer offset", () => {
    const input = parsePromotionForm(fd([
      ["nameEn", "Summer"], ["type", "percentage"], ["value", "10"],
      ["startsAt", "2027-07-01T09:00"], ["endsAt", "2026-12-20T09:00"],
      // A stale hidden offset from the page is ignored when the zone is known.
      ["tzOffsetMinutes", "120"],
    ]), "Africa/Cairo");
    expect(input.startsAt?.toISOString()).toBe("2027-07-01T06:00:00.000Z");
    expect(input.endsAt?.toISOString()).toBe("2026-12-20T07:00:00.000Z");
  });

  it("shows a stored summer instant at its own wall-clock time", () => {
    expect(toZonedInput(new Date("2027-07-01T06:00:00Z"), "Africa/Cairo")).toBe("2027-07-01T09:00");
    expect(toZonedInput(new Date("2026-12-20T07:00:00Z"), "Africa/Cairo")).toBe("2026-12-20T09:00");
    expect(toZonedInput(null, "Africa/Cairo")).toBe("");
  });
});

describe("parsePromotionForm — quantity offers (#237)", () => {
  it("reads the tier rows of one kind, skipping blank rows", () => {
    const input = parsePromotionForm(fd([
      ["nameEn", "Buy more"], ["type", "quantity_tiers"], ["productIds", "p1"], ["tierKind", "percent"],
      ["tierMin_0", "2"], ["tierValue_0", "10"], ["tierMin_1", "3"], ["tierValue_1", "15"], ["tierMin_2", ""], ["tierValue_2", ""],
    ]));
    expect(input.type).toBe("quantity_tiers");
    expect(input.tiers).toEqual([{ minQuantity: 2, kind: "percent", value: "10" }, { minQuantity: 3, kind: "percent", value: "15" }]);
  });

  it("sends no tiers for any other type", () => {
    expect(parsePromotionForm(fd([["nameEn", "x"], ["type", "percentage"], ["value", "5"], ["tierMin_0", "2"], ["tierValue_0", "1"]])).tiers).toBeNull();
  });
});
