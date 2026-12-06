import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { pool } from "@/db/client";
import { splitStatements } from "@/db/migration-sql";
import { seedInventoryTenant, seedItem, seedLocation } from "./test-helpers";

const MIGRATION = "drizzle/0056_stock_count_integrity.sql";

/**
 * The migration's two statements that matter when a database ALREADY holds
 * what the new rules forbid: the data repair, and the unique index that would
 * otherwise refuse to build.
 */
function repairAndIndex(): { repair: string; index: string } {
  const statements = splitStatements(readFileSync(MIGRATION, "utf8"));
  const repair = statements.find((s) => /\bDO \$\$/.test(s));
  const index = statements.find((s) => s.includes(`CREATE UNIQUE INDEX "stock_counts_one_open_per_location"`));
  if (!repair || !index) throw new Error("migration is missing its repair block or its unique index");
  return { repair, index };
}

describe("stock count integrity migration", () => {
  it("builds the one-open-count index on a database that already holds duplicates, keeping the most-counted count", async () => {
    const a = await seedInventoryTenant();
    const b = await seedInventoryTenant();
    const kitchenA = await seedLocation(a.tenantId, a.branchId, "kitchen");
    const shelfA = await seedLocation(a.tenantId, a.branchId, "retail");
    const kitchenB = await seedLocation(b.tenantId, b.branchId, "kitchen");
    const [flourA, eggsA] = [await seedItem(a.tenantId, { nameEn: "Flour" }), await seedItem(a.tenantId, { nameEn: "Eggs" })];
    const flourB = await seedItem(b.tenantId, { nameEn: "Flour" });
    const { repair, index } = repairAndIndex();

    // DDL is transactional in Postgres: the index is dropped, the old world
    // rebuilt, the migration replayed and everything rolled back, so the test
    // database is left exactly as migrated.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`DROP INDEX "stock_counts_one_open_per_location"`);
      const as = (tenantId: string) => client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      const openCount = async (tenantId: string, branchId: string, locationId: string, startedAt: string, itemIds: string[]) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO stock_counts (tenant_id, branch_id, location_id, started_at) VALUES ($1, $2, $3, $4) RETURNING id`,
          [tenantId, branchId, locationId, startedAt]);
        for (const itemId of itemIds) {
          await client.query(
            `INSERT INTO stock_count_lines (tenant_id, count_id, item_id, system_qty, counted_qty, variance_qty)
             VALUES ($1, $2, $3, 5, 4, -1)`, [tenantId, rows[0].id, itemId]);
        }
        return rows[0].id;
      };

      await as(a.tenantId);
      const mostCounted = await openCount(a.tenantId, a.branchId, kitchenA, "2026-01-01T08:00:00Z", [flourA, eggsA]);
      const fewer = await openCount(a.tenantId, a.branchId, kitchenA, "2026-01-02T08:00:00Z", [flourA]);
      const emptyNewest = await openCount(a.tenantId, a.branchId, kitchenA, "2026-01-03T08:00:00Z", []);
      const onlyOne = await openCount(a.tenantId, a.branchId, shelfA, "2026-01-01T08:00:00Z", [flourA]);
      // A line naming another tenant's item: the foreign key alone accepts it.
      await client.query(
        `INSERT INTO stock_count_lines (tenant_id, count_id, item_id, system_qty, counted_qty, variance_qty)
         VALUES ($1, $2, $3, 0, 1, 1)`, [a.tenantId, onlyOne, flourB]);
      await as(b.tenantId);
      const olderEmpty = await openCount(b.tenantId, b.branchId, kitchenB, "2026-01-01T08:00:00Z", []);
      const newerEmpty = await openCount(b.tenantId, b.branchId, kitchenB, "2026-01-02T08:00:00Z", []);
      await client.query(`SELECT set_config('app.tenant_id', '', true)`);

      await client.query(repair);
      await client.query(index);

      const statusOf = async (tenantId: string) => {
        await as(tenantId);
        const { rows } = await client.query<{ id: string; status: string; cancelled_at: Date | null }>(
          `SELECT id, status, cancelled_at FROM stock_counts`);
        return new Map(rows.map((r) => [r.id, r]));
      };
      const inA = await statusOf(a.tenantId);
      expect(inA.get(mostCounted)!.status).toBe("open");
      expect(inA.get(onlyOne)!.status).toBe("open");
      for (const id of [fewer, emptyNewest]) {
        expect(inA.get(id)).toMatchObject({ status: "cancelled", cancelled_at: expect.any(Date) });
      }
      // The dangling line is gone; the count's own line stays.
      const { rows: lines } = await client.query<{ item_id: string }>(
        `SELECT item_id FROM stock_count_lines WHERE count_id = $1`, [onlyOne]);
      expect(lines.map((l) => l.item_id)).toEqual([flourA]);

      // With nothing counted on either, the most recently started one survives.
      const inB = await statusOf(b.tenantId);
      expect(inB.get(newerEmpty)!.status).toBe("open");
      expect(inB.get(olderEmpty)!.status).toBe("cancelled");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
