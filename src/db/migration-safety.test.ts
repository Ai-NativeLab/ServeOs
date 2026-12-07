import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { readJournal } from "./migration-status";
import { migrationMode, splitStatements } from "./migration-sql";

/**
 * #227 review: production migrates during the build while the previous
 * deployment is still serving, so a statement that locks `orders` for the
 * length of a table rewrite or an index build stops checkout, the till sync
 * and every dashboard write for that long.
 *
 * Guarded from migration 0056 on (the first one written after this rule);
 * the ones before it are already applied everywhere and are history.
 */
const FIRST_GUARDED = 56;
const HOT_TABLES = ["orders", "order_items"];

const guarded = readJournal("drizzle").filter((e) => e.idx >= FIRST_GUARDED);
const statementsOf = (tag: string) => splitStatements(readFileSync(`drizzle/${tag}.sql`, "utf8"));
const onHot = (s: string, pattern: (t: string) => RegExp) => HOT_TABLES.some((t) => pattern(t).test(s));

describe("migrations do not lock the order tables on a populated database", () => {
  it.each(guarded.map((e) => [e.tag]))("%s adds no stored generated column to a hot table (a full rewrite)", (tag) => {
    const bad = statementsOf(tag).filter((s) => onHot(s, (t) => new RegExp(`ALTER TABLE "${t}" ADD COLUMN[^;]*GENERATED ALWAYS AS[^;]*STORED`, "i")));
    expect(bad).toEqual([]);
  });

  it.each(guarded.map((e) => [e.tag]))("%s builds every index on a hot table CONCURRENTLY", (tag) => {
    const bad = statementsOf(tag).filter((s) =>
      onHot(s, (t) => new RegExp(`CREATE\\s+(UNIQUE\\s+)?INDEX\\s+(?!CONCURRENTLY)[^;]*\\sON\\s+"${t}"`, "i")));
    expect(bad).toEqual([]);
  });

  it.each(guarded.map((e) => [e.tag]))("%s adds a foreign key on a hot table NOT VALID (validated separately)", (tag) => {
    const bad = statementsOf(tag).filter((s) =>
      onHot(s, (t) => new RegExp(`ALTER TABLE "${t}" ADD CONSTRAINT[^;]*FOREIGN KEY`, "i")) && !/NOT VALID/i.test(s));
    expect(bad).toEqual([]);
  });

  it.each(guarded.map((e) => [e.tag]))("%s can be run by the migration runner as written", (tag) => {
    expect(() => migrationMode(readFileSync(`drizzle/${tag}.sql`, "utf8"))).not.toThrow();
  });
});
