import { describe, it, expect } from "vitest";
import { PREVIEW_RENEW_MARGIN_MS, renewalDelay } from "./preview-session";

describe("renewalDelay — when the open customizer renews its preview link", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");

  it("renews a margin before the link expires", () => {
    const expiresAt = new Date(now + 60 * 60_000).toISOString();
    expect(renewalDelay(expiresAt, now)).toBe(60 * 60_000 - PREVIEW_RENEW_MARGIN_MS);
    expect(PREVIEW_RENEW_MARGIN_MS).toBeGreaterThanOrEqual(60_000);
  });

  it("renews almost at once when the link is already close to (or past) expiry", () => {
    expect(renewalDelay(new Date(now + 30_000).toISOString(), now)).toBe(1_000);
    expect(renewalDelay(new Date(now - 30_000).toISOString(), now)).toBe(1_000);
  });

  it("treats an unreadable expiry as due now", () => {
    expect(renewalDelay("not a date", now)).toBe(1_000);
  });
});
