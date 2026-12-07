import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { applyMigrations } from "./run-migrations";
import { NO_TRANSACTION_MARKER } from "./migration-sql";

/**
 * The runner against a recording fake pool — never the real ledger: a test
 * that wrote rows to `drizzle.__drizzle_migrations` would move the watermark
 * and silently disable every later real migration.
 */
function fakePool(invalidIndexes: string[] = []) {
  const log: string[] = [];
  const query = async (text: string, params?: unknown[]) => {
    log.push(text.trim().split("\n")[0]);
    if (/from drizzle.__drizzle_migrations/.test(text)) return { rows: [], rowCount: 0 };
    if (/indisvalid/.test(text)) {
      const name = String(params?.[0]);
      return { rows: invalidIndexes.includes(name) ? [{ x: 1 }] : [], rowCount: invalidIndexes.includes(name) ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = { query, release: () => {} };
  return { pool: { query, connect: async () => client } as unknown as Pool, log };
}

function folder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  mkdirSync(join(dir, "meta"));
  const entries = Object.keys(files).map((tag, idx) => ({ idx, version: "7", when: 1000 + idx, tag, breakpoints: true }));
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries }));
  for (const [tag, sql] of Object.entries(files)) writeFileSync(join(dir, `${tag}.sql`), sql);
  return dir;
}

describe("applyMigrations — no-transaction migrations", () => {
  it("runs each statement on its own, outside BEGIN/COMMIT, then records the migration", async () => {
    const dir = folder({
      "0001_idx": `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "a_idx" ON "a" ("x");--> statement-breakpoint\nALTER TABLE "a" VALIDATE CONSTRAINT "fk";`,
    });
    const { pool, log } = fakePool();
    await applyMigrations(pool, dir);

    expect(log).not.toContain("BEGIN");
    const create = log.findIndex((l) => l.startsWith(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "a_idx"`));
    const validate = log.findIndex((l) => l.startsWith(`ALTER TABLE "a" VALIDATE`));
    const ledger = log.findIndex((l) => l.startsWith("insert into drizzle.__drizzle_migrations"));
    expect(create).toBeGreaterThan(-1);
    expect(validate).toBeGreaterThan(create);
    expect(ledger).toBeGreaterThan(validate);
  });

  it("drops an INVALID index a failed earlier build left behind before building it again", async () => {
    const dir = folder({
      "0001_idx": `${NO_TRANSACTION_MARKER}\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "a_idx" ON "a" ("x");`,
    });
    const { pool, log } = fakePool(["a_idx"]);
    await applyMigrations(pool, dir);
    const drop = log.findIndex((l) => l.startsWith(`DROP INDEX CONCURRENTLY IF EXISTS "a_idx"`));
    const create = log.findIndex((l) => l.startsWith(`CREATE INDEX CONCURRENTLY`));
    expect(drop).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(drop);
  });

  it("keeps an ordinary migration in one transaction with its ledger row", async () => {
    const dir = folder({ "0001_t": `CREATE TABLE "a" ();` });
    const { pool, log } = fakePool();
    await applyMigrations(pool, dir);
    expect(log.slice(-4)).toEqual([
      "BEGIN", `CREATE TABLE "a" ();`, "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", "COMMIT",
    ]);
  });
});
