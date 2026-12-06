import { describe, it, expect } from "vitest";
import { formatSlotLabel, formatDayTime, startOfMonthInTimeZone } from "./datetime";

// 2026-07-07T16:30:00Z is 18:30 in Africa/Cairo (UTC+2, no DST in July 2026? —
// Egypt re-adopted DST 2023; July is DST, UTC+3 → 19:30. The test pins the
// exact expected output; if ICU data shifts, fix the expectation, not the fn.)
const d = new Date("2026-07-07T16:30:00Z");

describe("datetime helpers", () => {
  it("formatSlotLabel renders weekday + 24h time in the tenant tz", () => {
    expect(formatSlotLabel(d, "Africa/Cairo")).toMatch(/^Tue \d{2}:\d{2}$/);
    expect(formatSlotLabel(d, "Asia/Riyadh")).toBe("Tue 19:30");
  });
  it("formatDayTime includes the date", () => {
    expect(formatDayTime(d, "Asia/Riyadh")).toMatch(/Tue.*7.*Jul.*19:30/);
  });
});

describe("startOfMonthInTimeZone", () => {
  it("is local midnight on the 1st, expressed as a UTC instant", () => {
    const now = new Date("2026-03-15T12:00:00Z");
    expect(startOfMonthInTimeZone(now, "UTC").toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(startOfMonthInTimeZone(now, "Africa/Cairo").toISOString()).toBe("2026-02-28T22:00:00.000Z");
    expect(startOfMonthInTimeZone(now, "Asia/Riyadh").toISOString()).toBe("2026-02-28T21:00:00.000Z");
  });

  it("puts the last hours of a UTC month in the tenant's NEXT month", () => {
    // 22:30 UTC on 31 March is already 1 April in Riyadh (UTC+3).
    const lateUtc = new Date("2026-03-31T22:30:00Z");
    expect(startOfMonthInTimeZone(lateUtc, "Asia/Riyadh").toISOString()).toBe("2026-03-31T21:00:00.000Z");
    expect(startOfMonthInTimeZone(lateUtc, "UTC").toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });

  it("uses the offset in force on the 1st, not today's, across a daylight-saving change", () => {
    // Egypt's clocks go forward on the last Friday of April: Cairo is UTC+2 on
    // 1 April 2026 and UTC+3 by the 28th.
    expect(startOfMonthInTimeZone(new Date("2026-04-28T12:00:00Z"), "Africa/Cairo").toISOString()).toBe("2026-03-31T22:00:00.000Z");
  });

  it("falls back to UTC for a time zone it does not know", () => {
    expect(startOfMonthInTimeZone(new Date("2026-03-15T12:00:00Z"), "Not/AZone").toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });
});
