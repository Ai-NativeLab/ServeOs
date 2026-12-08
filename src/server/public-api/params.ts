import { and, desc, sql, type SQL, type AnyColumn } from "drizzle-orm";
import { PublicApiError, notFound } from "./errors";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 100;

export const isUuid = (s: string) => UUID_RE.test(s);

/** A path id that is not a uuid cannot exist: 404, not a 500 from Postgres. */
export function pathId(id: string | undefined, what: string): string {
  if (!id || !isUuid(id)) throw notFound(what);
  return id;
}

export function invalidParam(name: string, message: string): PublicApiError {
  return new PublicApiError(400, "invalid_parameter", `Invalid query parameter "${name}": ${message}`, { parameter: name });
}

export function parseLimit(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (raw === null) return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) throw invalidParam("limit", `integer 1-${MAX_LIMIT}`);
  return n;
}

export function uuidParam(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  if (!isUuid(v)) throw invalidParam(name, "must be a uuid");
  return v;
}

export function enumParam<T extends string>(url: URL, name: string, values: readonly T[]): T | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  if (!(values as readonly string[]).includes(v)) throw invalidParam(name, `one of ${values.join(", ")}`);
  return v as T;
}

export function dateParam(url: URL, name: string): Date | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw invalidParam(name, "ISO-8601 timestamp");
  return d;
}

/**
 * Keyset cursor over (timestamp, id) descending. The timestamp travels as
 * Postgres's own text rendering (microsecond precision): a JS Date would round
 * to milliseconds and make the keyset skip or repeat rows that share a
 * millisecond.
 */
type Cursor = { ts: string; id: string };
/** Postgres `timestamptz::text`, e.g. `2026-12-09 10:00:00.123456+02`. */
const PG_TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)?$/;

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.ts, c.id])).toString("base64url");
}

export function decodeCursor(url: URL): Cursor | undefined {
  const raw = url.searchParams.get("cursor");
  if (raw === null) return undefined;
  try {
    const [ts, id] = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof ts !== "string" || typeof id !== "string" || !isUuid(id) || !PG_TS_RE.test(ts)) {
      throw new Error("bad");
    }
    return { ts, id };
  } catch {
    throw new PublicApiError(400, "invalid_cursor", "The cursor was not issued by this API.");
  }
}

/** WHERE fragment + ORDER BY for a descending keyset page. */
export function keyset(tsCol: AnyColumn, idCol: AnyColumn, cursor: Cursor | undefined): { where: SQL | undefined; orderBy: SQL[] } {
  return {
    where: cursor ? sql`(${tsCol}, ${idCol}) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)` : undefined,
    orderBy: [desc(tsCol), desc(idCol)],
  };
}

/** The column's exact text for the next cursor. */
export const tsText = (col: AnyColumn) => sql<string>`${col}::text`;

/** Fetch limit+1 rows; returns the page and the next cursor. */
export function page<T extends { _ts: string; id: string }, R>(rows: T[], limit: number, map: (row: T) => R) {
  const more = rows.length > limit;
  const slice = more ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return {
    data: slice.map(map),
    next_cursor: more && last ? encodeCursor({ ts: last._ts, id: last.id }) : null,
  };
}

export const allOf = (...conds: (SQL | undefined)[]) => and(...conds.filter((c): c is SQL => c !== undefined));
