import { createHash } from "node:crypto";

/**
 * How a coupon code is matched at the till (#225 review #3): sha256 of
 * "<tenantId>:<CODE>", CODE trimmed and upper-cased. The server sends coupons
 * with this hash instead of the code, so the till's cache is not a list of
 * every live code. Must match `couponCodeHash` in
 * `src/server/promotions/coupon-hash.ts` — both are pinned to the same vector.
 */
export function couponCodeHash(tenantId: string, code: string): string {
  return createHash("sha256").update(`${tenantId}:${code.trim().toUpperCase()}`).digest("hex");
}
