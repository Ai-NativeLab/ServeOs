import { sql } from "drizzle-orm";
import type { db } from "@/db/client";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A business day: local midnight to the next local midnight in the tenant's time zone. */
export type BusinessDayWindow = { businessDate: string; timeZone: string; start: Date; end: Date };

export function assertBusinessDate(day: string): void {
  if (!DATE_RE.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new Error(`not a YYYY-MM-DD business date: ${JSON.stringify(day)}`);
  }
}

/**
 * The UTC instants that bound `day` in `timeZone`. Computed by Postgres, which
 * owns the tz database the stored timestamps are bucketed with everywhere else
 * (`AT TIME ZONE`), so a DST day is 23 or 25 hours and is never split.
 */
export async function businessDayWindow(tx: Tx, day: string, timeZone: string): Promise<BusinessDayWindow> {
  assertBusinessDate(day);
  const { rows } = await tx.execute<{ start: Date | string; end: Date | string }>(sql`
    SELECT (${day}::date::timestamp AT TIME ZONE ${timeZone}) AS start,
           ((${day}::date + 1)::timestamp AT TIME ZONE ${timeZone}) AS "end"`);
  return { businessDate: day, timeZone, start: new Date(rows[0].start), end: new Date(rows[0].end) };
}

/** The calendar date of `at` in `timeZone`, as YYYY-MM-DD. */
export function localDate(at: Date, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** The day before `day` (YYYY-MM-DD), on the calendar — no time zone involved. */
export function previousDate(day: string, by = 1): string {
  assertBusinessDate(day);
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - by);
  return d.toISOString().slice(0, 10);
}
