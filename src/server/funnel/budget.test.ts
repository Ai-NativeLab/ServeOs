import { describe, it, expect } from "vitest";
import { takeFunnelBudget } from "./budget";

describe("funnel beacon budgets (Postgres)", () => {
  it("allow exactly the limit per key per minute, atomically under concurrency, and reset the next minute", async () => {
    const now = new Date("2026-12-08T10:00:10Z");
    const results = await Promise.all(Array.from({ length: 12 }, () => takeFunnelBudget("t:test-key", 10, now)));
    expect(results.filter(Boolean)).toHaveLength(10);
    expect(await takeFunnelBudget("t:other-key", 10, now)).toBe(true);
    expect(await takeFunnelBudget("t:test-key", 10, new Date("2026-12-08T10:01:00Z"))).toBe(true);
  });
});
