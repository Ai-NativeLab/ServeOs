/**
 * What the stock count routes share: reading a body, narrowing count lines and
 * turning the count's domain errors into statuses. Lives beside the routes
 * rather than in them because a route module may only export its HTTP handlers.
 */
import { NextResponse, type NextRequest } from "next/server";
import { isUuid } from "@/lib/uuid";
import { MAX_COUNT_QTY } from "@/lib/count-qty";
import {
  InventoryConfigError, StockCountConflictError, StockCountInputError, StockCountMovementError,
} from "@/server/inventory/errors";
import type { CountEntry } from "@/server/inventory/service";

/** A sheet is one row per item; nobody posts more lines than this in one call. */
const MAX_LINES = 2000;

export const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 });

/** `req.json()` throws on a body that is not JSON, which would surface as a 500. */
export async function readBody(req: NextRequest): Promise<Record<string, unknown> | NextResponse> {
  try {
    const body: unknown = await req.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return badRequest("the body must be a JSON object");
    return body as Record<string, unknown>;
  } catch {
    return badRequest("the body must be valid JSON");
  }
}

/**
 * Narrows posted count lines. Only what can be judged without the database is
 * judged here — shape, ids, and that a quantity is a number in range. Whether
 * a quantity suits the item's unit, and whether the item is this tenant's, the
 * service decides, because only it can see the item.
 */
export function parseCountLines(raw: unknown): CountEntry[] | { error: string } {
  if (!Array.isArray(raw)) return { error: "lines must be an array" };
  if (raw.length > MAX_LINES) return { error: `at most ${MAX_LINES} lines per request` };
  const lines: CountEntry[] = [];
  for (const l of raw) {
    const row = (l ?? {}) as Record<string, unknown>;
    if (!isUuid(row.itemId)) return { error: "each line needs a uuid itemId" };
    const qty = row.countedQty;
    if (qty !== null && !(typeof qty === "number" && Number.isFinite(qty) && qty >= 0 && qty <= MAX_COUNT_QTY)) {
      return { error: `each line needs a countedQty between 0 and ${MAX_COUNT_QTY}, or null to un-count the item` };
    }
    if (row.expectedVersion !== undefined && !Number.isInteger(row.expectedVersion)) {
      return { error: "expectedVersion must be an integer" };
    }
    if (row.recount !== undefined && typeof row.recount !== "boolean") return { error: "recount must be a boolean" };
    lines.push({
      itemId: row.itemId, countedQty: qty as number | null,
      ...(row.expectedVersion !== undefined ? { expectedVersion: row.expectedVersion as number } : {}),
      ...(row.recount === true ? { recount: true } : {}),
    });
  }
  return lines;
}

/**
 * The status for each way a count can refuse: 404 for a count or location that
 * names nothing, 409 where the request was fine but the count has moved on
 * (closed, changed by someone else, stock moved), 400 for input that could
 * never be accepted. Anything else is a bug and rethrows.
 */
export function countErrorResponse(e: unknown): NextResponse {
  if (e instanceof StockCountConflictError || e instanceof StockCountMovementError) {
    return NextResponse.json({ error: e.messageFor("en"), code: e.code, lines: e.lines }, { status: 409 });
  }
  if (e instanceof StockCountInputError) {
    const status = e.reason === "not_found" || e.reason === "location_not_found" ? 404
      : e.reason === "not_open" || e.reason === "cancelled" || e.reason === "changed_since_review" ? 409
      : 400;
    return NextResponse.json({ error: e.messageFor("en"), code: e.reason }, { status });
  }
  if (e instanceof InventoryConfigError) return NextResponse.json({ error: e.message }, { status: 400 });
  throw e;
}
