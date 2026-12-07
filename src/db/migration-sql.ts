/**
 * Reading drizzle's generated migration SQL. Pure — no filesystem, no database.
 *
 * The only interesting part is `partitionEnumAdditions`. Postgres refuses to let
 * a transaction use an enum value that the same transaction added:
 *
 *     ERROR: unsafe use of new value "pending_verification" of enum type invoice_status
 *     HINT:  New enum values must be committed before they can be used.
 *
 * drizzle's migrator runs every pending migration inside ONE transaction, and
 * `0017_gigantic_fantastic_four.sql` adds `invoice_status.pending_verification`
 * and then builds a partial index whose predicate names it. Against an empty
 * database that combination cannot succeed, which is why `ALTER TYPE … ADD
 * VALUE` has to be lifted out and committed on its own first.
 */

export type EnumAddition = {
  /** The original statement, run verbatim so `BEFORE`/`AFTER` placement survives. */
  statement: string;
  type: string;
  value: string;
};

/**
 * Only `ADD VALUE` carries the same-transaction restriction, so the match is
 * deliberately narrow: any other `ALTER TYPE` stays with the transactional
 * statements where it belongs.
 */
const ENUM_ADDITION = /^\s*ALTER\s+TYPE\s+(?:"?public"?\.)?"?(\w+)"?\s+ADD\s+VALUE\s+'((?:[^']|'')*)'/i;

/** Splits a migration file into statements on drizzle's breakpoint marker. */
export function splitStatements(sql: string): string[] {
  return sql
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/**
 * Splits statements into the enum additions that must be committed first and
 * the rest, which stay transactional. Order within each group is preserved —
 * `ADD VALUE … BEFORE 'x'` positions a label relative to the ones already
 * there, so resequencing them would change the resulting enum.
 */
export function partitionEnumAdditions(statements: string[]): {
  enumAdditions: EnumAddition[];
  rest: string[];
} {
  const enumAdditions: EnumAddition[] = [];
  const rest: string[] = [];

  for (const statement of statements) {
    const match = ENUM_ADDITION.exec(statement);
    if (match) {
      enumAdditions.push({ statement, type: match[1], value: match[2].replace(/''/g, "'") });
    } else {
      rest.push(statement);
    }
  }

  return { enumAdditions, rest };
}

/**
 * A migration file that starts with this line runs WITHOUT a transaction: each
 * statement commits on its own, and the ledger row is written after the last
 * one succeeds. It exists for `CREATE INDEX CONCURRENTLY`, which Postgres
 * refuses inside a transaction block and which is the only way to index a
 * populated table without blocking its writes.
 *
 * The price is atomicity: a failure part-way leaves the earlier statements
 * applied and the migration unrecorded, so the next run starts again from the
 * top. Every statement in such a file must therefore be safe to re-run
 * (`IF NOT EXISTS`, `VALIDATE CONSTRAINT`, an idempotent backfill), and an
 * INVALID index a failed concurrent build left behind is dropped before the
 * build is retried (see `applyMigration`).
 */
export const NO_TRANSACTION_MARKER = "-- migrate:no-transaction";

const CONCURRENT_INDEX = /^\s*(?:--[^\n]*\n\s*)*CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?/i;

export type MigrationMode = "transaction" | "no-transaction";

/** How a migration file must be run. Throws on a file that could never succeed as written. */
export function migrationMode(sql: string): MigrationMode {
  if (sql.trimStart().startsWith(NO_TRANSACTION_MARKER)) return "no-transaction";
  if (splitStatements(sql).some((s) => CONCURRENT_INDEX.test(s))) {
    throw new Error(
      `CREATE INDEX CONCURRENTLY cannot run inside a transaction: start the file with "${NO_TRANSACTION_MARKER}" ` +
      "and keep every statement in it safe to re-run.",
    );
  }
  return "transaction";
}

/** The index a `CREATE INDEX CONCURRENTLY` statement builds, or null for any other statement. */
export function concurrentIndexName(statement: string): string | null {
  return CONCURRENT_INDEX.exec(statement)?.[1] ?? null;
}
