import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Pool } from "pg";

/**
 * Runs with the real `pg` — constructing a Pool opens no connection — and
 * alongside the suite's own truncate harness, which uses this same client, so
 * nothing here may leave the shared pool unusable.
 */
const KEY = Symbol.for("serveos.db");
const sharedPool = () => (globalThis as unknown as Record<symbol, { pool: Pool } | undefined>)[KEY]?.pool;

beforeEach(() => {
  // The no-database config loads no .env file; any syntactically valid URL will do.
  if (!process.env.DATABASE_URL) vi.stubEnv("DATABASE_URL", "postgresql://u:p@127.0.0.1:1/none");
  vi.resetModules();
});
afterEach(() => vi.unstubAllEnvs());

describe("the database client", () => {
  it("can be imported without DATABASE_URL — a build must not need credentials", async () => {
    vi.stubEnv("DATABASE_URL", "");
    await expect(import("./client")).resolves.toBeDefined();
  });

  // The proxy is bundled apart from the routes, so it evaluates this module a
  // second time in the same process. Module-level state would give it a
  // second pool; the pool lives on globalThis so both copies share one.
  it("shares one pool between separately evaluated copies of the module", async () => {
    const first = await import("./client");
    void first.pool.options;
    const pool = sharedPool();
    expect(pool).toBeDefined();

    vi.resetModules();
    const second = await import("./client");
    void second.pool.options;

    expect(second).not.toBe(first);
    expect(sharedPool()).toBe(pool);
  });

  it("builds a fresh pool after the shared one was ended", async () => {
    const { pool } = await import("./client");
    void pool.options;
    const before = sharedPool();
    await pool.end();
    void pool.options;
    expect(sharedPool()).not.toBe(before);
    expect(sharedPool()?.ended).toBe(false);
  });
});
