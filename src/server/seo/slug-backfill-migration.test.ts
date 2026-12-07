import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pool } from "@/db/client";
import { splitStatements } from "@/db/migration-sql";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";
import { seedDefaultPlans } from "@/server/subscription/plans.seed";
import { startTrial } from "@/server/subscription/service";
import { createCategory, createProduct } from "@/server/catalog/service";

/**
 * G2 (S4): the migration that gives every EXISTING product and category a
 * slug. It must work with FORCE row-level security left ON — iterating tenants
 * and setting `app.tenant_id` per tenant, as `withTenant` does — so it never
 * lifts FORCE (which needs an ACCESS EXCLUSIVE lock and lets the app role
 * bypass RLS meanwhile).
 *
 * The test runs the migration's own SQL against rows whose slugs were blanked,
 * inside a transaction that is rolled back: the unique indexes the migration
 * builds are dropped first (it recreates them), so blank slugs can coexist.
 */
const MARKER = "G2 slug backfill";

function backfillMigration(): { tag: string; sql: string } {
  const tag = readdirSync("drizzle").filter((f) => f.endsWith(".sql"))
    .find((f) => readFileSync(join("drizzle", f), "utf8").includes(MARKER));
  if (!tag) throw new Error(`no migration contains "${MARKER}"`);
  return { tag, sql: readFileSync(join("drizzle", tag), "utf8") };
}

async function store(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  await seedDefaultPlans();
  await startTrial(t.id, "pro");
  const cat = await createCategory(t.id, { nameEn: "Main Dishes", nameAr: "أطباق" });
  const pizza = await createProduct(t.id, { nameEn: "Pizza", nameAr: "بيتزا", basePrice: "1", categoryId: cat.id });
  const pizza2 = await createProduct(t.id, { nameEn: "Pizza!", nameAr: "بيتزا", basePrice: "1", categoryId: cat.id });
  const foul = await createProduct(t.id, { nameEn: "فول", nameAr: "فول", basePrice: "1", categoryId: cat.id });
  return { tenantId: t.id, cat, pizza, pizza2, foul };
}

describe("slug backfill migration", () => {
  it("never lifts FORCE row-level security", () => {
    const { sql } = backfillMigration();
    expect(sql).not.toMatch(/NO\s+FORCE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).not.toMatch(/DISABLE\s+ROW\s+LEVEL\s+SECURITY/i);
    expect(sql).toMatch(/set_config\('app\.tenant_id'/);
  });

  it("slugs every tenant's existing rows under FORCE RLS: per tenant, de-duplicated, with an id fallback", async () => {
    const a = await store("bf-a");
    const b = await store("bf-b");
    const { sql } = backfillMigration();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DROP INDEX IF EXISTS products_tenant_slug");
      await client.query("DROP INDEX IF EXISTS categories_tenant_slug");
      for (const t of [a.tenantId, b.tenantId]) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [t]);
        await client.query("UPDATE products SET slug = ''");
        await client.query("UPDATE categories SET slug = ''");
      }
      await client.query("SELECT set_config('app.tenant_id', '', true)");

      for (const statement of splitStatements(sql)) await client.query(statement);

      const force = await client.query<{ relname: string; relforcerowsecurity: boolean }>(
        "SELECT relname, relforcerowsecurity FROM pg_class WHERE relname IN ('products', 'categories') ORDER BY relname");
      expect(force.rows).toEqual([
        { relname: "categories", relforcerowsecurity: true },
        { relname: "products", relforcerowsecurity: true },
      ]);

      for (const s of [a, b]) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [s.tenantId]);
        const { rows } = await client.query<{ id: string; slug: string }>("SELECT id, slug FROM products");
        const slugOf = new Map(rows.map((r) => [r.id, r.slug]));
        expect(slugOf.get(s.pizza.id)).toBe("pizza");
        expect(slugOf.get(s.pizza2.id)).toBe(`pizza-${s.pizza2.id.replace(/-/g, "").slice(0, 6)}`);
        expect(slugOf.get(s.foul.id)).toBe(`item-${s.foul.id.replace(/-/g, "").slice(0, 8)}`);
        const cats = await client.query<{ slug: string }>("SELECT slug FROM categories");
        expect(cats.rows.map((r) => r.slug)).toEqual(["main-dishes"]);
      }
      // The unique indexes are back.
      const idx = await client.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE indexname IN ('products_tenant_slug', 'categories_tenant_slug') ORDER BY indexname");
      expect(idx.rows.map((r) => r.indexname)).toEqual(["categories_tenant_slug", "products_tenant_slug"]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
