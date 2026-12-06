import { NextResponse } from "next/server";
import { isUuid } from "@/lib/uuid";

/** The `code` every id-shape refusal carries, so a client can tell it apart. */
export const INVALID_ID_CODE = "invalid_id";

/** Field name → the value sent for it. An array means "every element". */
type IdFields = Record<string, unknown>;

function firstMalformed(fields: IdFields, optional: boolean): string | null {
  for (const [field, value] of Object.entries(fields)) {
    for (const id of Array.isArray(value) ? value : [value]) {
      if (optional && (id === undefined || id === null)) continue;
      if (!isUuid(id)) return field;
    }
  }
  return null;
}

/**
 * The one id-shape guard for route handlers (#176). Route params, query strings
 * and request bodies are user input, and every id column is a Postgres `uuid`:
 * a string that is not one cannot name a row, but handing it to the driver
 * raises `invalid input syntax for type uuid`, which is no `DomainError` and so
 * surfaced as a 500 — a routine bad request, logged as an outage.
 *
 * Call it BEFORE the first query and return what it returns:
 *
 *   const invalidId = invalidIdResponse({ id }, { lotId: body.lotId });
 *   if (invalidId) return invalidId;
 *
 * `required` ids must be UUIDs. `optional` ids may be absent (`undefined` /
 * `null`) but, when sent, must be UUIDs too — an empty string is not "absent".
 * Pass an array to check every element (`lines.map((l) => l.itemId)`).
 *
 * Answers 422 with `code: "invalid_id"` and the offending `field`. It never
 * echoes the value: the response must not reflect arbitrary client input.
 *
 * Lives beside the routes rather than in them because a route module may only
 * export its HTTP handlers.
 */
export function invalidIdResponse(required: IdFields, optional: IdFields = {}): NextResponse | null {
  const field = firstMalformed(required, false) ?? firstMalformed(optional, true);
  if (field === null) return null;
  return NextResponse.json({ error: `Invalid ${field}`, code: INVALID_ID_CODE, field }, { status: 422 });
}

/** A body's `lines`-style array as plain records, so their ids can be read
 *  without each route re-deriving the same defensive cast. Anything that is not
 *  an array of objects yields no rows — the route's own shape check reports it. */
export function rows(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null);
}
