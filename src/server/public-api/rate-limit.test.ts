import { describe, it, expect } from "vitest";
import { consumeRateLimit, sweepRateLimitWindows } from "./rate-limit";
import { seedApiKey } from "./test-helpers";
import { db } from "@/db/client";
import { apiRateLimitWindows } from "./schema";

describe("per-key rate limiter (Postgres fixed window)", () => {
  it("allows up to the limit in one window, then refuses with a reset time", async () => {
    const { keyId } = await seedApiKey(["orders:read"]);
    const now = new Date("2026-12-09T10:00:10Z");
    for (let i = 1; i <= 3; i++) {
      const r = await consumeRateLimit(keyId, 3, now);
      expect(r).toMatchObject({ allowed: true, limit: 3, remaining: 3 - i });
    }
    const refused = await consumeRateLimit(keyId, 3, now);
    expect(refused.allowed).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.resetAt.toISOString()).toBe("2026-12-09T10:01:00.000Z");
    expect(refused.retryAfterSeconds).toBe(50);
  });

  it("starts a fresh window each minute and counts keys independently", async () => {
    const a = await seedApiKey(["orders:read"]);
    const b = await seedApiKey(["orders:read"]);
    const t0 = new Date("2026-12-09T10:00:59Z");
    expect((await consumeRateLimit(a.keyId, 1, t0)).allowed).toBe(true);
    expect((await consumeRateLimit(a.keyId, 1, t0)).allowed).toBe(false);
    expect((await consumeRateLimit(b.keyId, 1, t0)).allowed).toBe(true);
    expect((await consumeRateLimit(a.keyId, 1, new Date("2026-12-09T10:01:00Z"))).allowed).toBe(true);
  });

  it("counts concurrent requests exactly", async () => {
    const { keyId } = await seedApiKey(["orders:read"]);
    const now = new Date("2026-12-09T11:00:00Z");
    const results = await Promise.all(Array.from({ length: 10 }, () => consumeRateLimit(keyId, 5, now)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("sweeps windows older than an hour", async () => {
    const { keyId } = await seedApiKey(["orders:read"]);
    await consumeRateLimit(keyId, 5, new Date("2026-12-09T08:00:00Z"));
    await consumeRateLimit(keyId, 5, new Date("2026-12-09T09:59:00Z"));
    await sweepRateLimitWindows(new Date("2026-12-09T10:00:00Z"));
    const rows = await db.select().from(apiRateLimitWindows);
    expect(rows.map((r) => r.windowStart.toISOString())).toEqual(["2026-12-09T09:59:00.000Z"]);
  });
});
