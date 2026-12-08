import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { funnelDayKeys } from "./schema";
import { issuePageToken, verifyPageToken, visitorHash, purgeOldDayKeys, PAGE_TOKEN_TTL_MS } from "./keys";

const T = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const V = "11111111-1111-4111-8111-111111111111";
const W = "22222222-2222-4222-8222-222222222222";

describe("funnel page tokens", () => {
  it("are valid only for the store and visitor they were issued to, and only for a short while", async () => {
    const now = new Date();
    const token = await issuePageToken(T, V, now);
    expect(await verifyPageToken(token, T, V, now)).toBe(true);
    expect(await verifyPageToken(token, T, W, now)).toBe(false);
    expect(await verifyPageToken(token, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", V, now)).toBe(false);
    expect(await verifyPageToken(token, T, V, new Date(now.getTime() + PAGE_TOKEN_TTL_MS + 1000))).toBe(false);
    expect(await verifyPageToken(`${token.slice(0, -2)}AA`, T, V, now)).toBe(false);
    expect(await verifyPageToken("forged.token", T, V, now)).toBe(false);
    expect(await verifyPageToken(null, T, V, now)).toBe(false);
  });
});

describe("visitor hash", () => {
  it("is stable within a day, differs across days, and never contains the id", async () => {
    const d1 = new Date("2026-12-08T10:00:00Z");
    const h1 = await visitorHash(V, d1);
    expect(await visitorHash(V, new Date("2026-12-08T22:00:00Z"))).toBe(h1);
    expect(await visitorHash(W, d1)).not.toBe(h1);
    expect(await visitorHash(V, new Date("2026-12-09T10:00:00Z"))).not.toBe(h1);
    expect(h1).not.toContain(V.slice(0, 8));
  });

  it("forgets day keys after two days, so old hashes cannot be linked again", async () => {
    await visitorHash(V, new Date("2026-12-01T10:00:00Z"));
    await visitorHash(V, new Date("2026-12-08T10:00:00Z"));
    await purgeOldDayKeys(new Date("2026-12-08T12:00:00Z"));
    const days = (await db.select({ day: funnelDayKeys.day }).from(funnelDayKeys)).map((r) => r.day);
    expect(days).toEqual(["2026-12-08"]);
  });
});
