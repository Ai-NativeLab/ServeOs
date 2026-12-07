import { NextResponse } from "next/server";

/** The `code` every out-of-enum filter refusal carries, so a client can tell it apart. */
export const INVALID_PARAMETER_CODE = "invalid_parameter";

type EnumParam<T extends string> =
  | { value: T | undefined; invalid: null }
  | { value: undefined; invalid: NextResponse };

/**
 * Reads an ENUM-valued query parameter (#176) — the sibling of
 * `invalidIdResponse` for the other column type a query string can reach.
 *
 * A list route's `?status=` / `?kind=` filter ends up compared with a Postgres
 * enum column. Cast in TypeScript (`as never`, `as StockCount["status"]`) it
 * reaches the driver whatever it says, and a value outside the enum raises
 * `invalid input value for enum …` — no `DomainError`, so a 500: a routine bad
 * request logged as an outage.
 *
 * Call it BEFORE the first query; return `invalid` when it is set, otherwise
 * use `value` (already narrowed to the enum):
 *
 *   const status = enumQueryParam(p, "status", poStatusEnum.enumValues);
 *   if (status.invalid) return status.invalid;
 *   … listPurchaseOrders(tenantId, { status: status.value })
 *
 * Absent and empty (`?status=`) both mean "no filter" — `value` is undefined —
 * which is how every list service already reads a falsy filter. Anything else
 * must match one of `allowed` EXACTLY (no trimming, no case folding).
 *
 * Answers 422 with `code: "invalid_parameter"`, the `field` and the `allowed`
 * values. It never echoes what was sent: the response must not reflect
 * arbitrary client input.
 *
 * Lives beside the routes rather than in them because a route module may only
 * export its HTTP handlers.
 */
export function enumQueryParam<T extends string>(
  params: URLSearchParams, field: string, allowed: readonly T[],
): EnumParam<T> {
  const raw = params.get(field);
  if (raw === null || raw === "") return { value: undefined, invalid: null };
  if ((allowed as readonly string[]).includes(raw)) return { value: raw as T, invalid: null };
  return {
    value: undefined,
    invalid: NextResponse.json(
      { error: `Invalid ${field}`, code: INVALID_PARAMETER_CODE, field, allowed: [...allowed] },
      { status: 422 },
    ),
  };
}

type DateParam = { value: Date | undefined; invalid: null } | { value: undefined; invalid: NextResponse };

/**
 * Reads a DATE-valued query parameter (`?from=`, `?to=`). Same contract as
 * `enumQueryParam`: absent or empty is "no filter"; anything that does not
 * parse is refused 422 with `code: "invalid_parameter"` and the `field`.
 * Unchecked, `new Date("garbage")` is an Invalid Date, and the driver throws
 * `Invalid time value` serialising it — a 500 for a mistyped filter.
 */
export function dateQueryParam(params: URLSearchParams, field: string): DateParam {
  const raw = params.get(field);
  if (raw === null || raw === "") return { value: undefined, invalid: null };
  const value = new Date(raw);
  if (!Number.isNaN(value.getTime())) return { value, invalid: null };
  return {
    value: undefined,
    invalid: NextResponse.json({ error: `Invalid ${field}`, code: INVALID_PARAMETER_CODE, field }, { status: 422 }),
  };
}
