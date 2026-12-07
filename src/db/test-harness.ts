import { sql } from "drizzle-orm";
import { db } from "./client";

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Truncate all app tables between tests.
 *
 * Tables that refuse TRUNCATE (the loyalty tables' `*_no_truncate` triggers,
 * migration 0064) have those triggers switched off for this one transaction
 * and back on before it commits — the table owner's right, which the test
 * database's role holds. Production code never truncates.
 */
export async function truncateAll() {
  const { rows } = await db.execute<{ tablename: string }>(sql`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '__drizzle_migrations'
  `);
  if (rows.length === 0) return;
  const list = rows.map((r) => quote(r.tablename)).join(", ");
  const { rows: guards } = await db.execute<{ table_name: string; trigger_name: string }>(sql`
    SELECT c.relname AS table_name, t.tgname AS trigger_name
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname LIKE '%\\_no\\_truncate'
  `);
  if (guards.length === 0) {
    await db.execute(sql.raw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`));
    return;
  }
  await db.transaction(async (tx) => {
    for (const g of guards) await tx.execute(sql.raw(`ALTER TABLE ${quote(g.table_name)} DISABLE TRIGGER ${quote(g.trigger_name)}`));
    await tx.execute(sql.raw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`));
    for (const g of guards) await tx.execute(sql.raw(`ALTER TABLE ${quote(g.table_name)} ENABLE TRIGGER ${quote(g.trigger_name)}`));
  });
}
