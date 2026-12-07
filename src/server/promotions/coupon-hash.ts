import { createHash } from "node:crypto";
import { normalizeCouponCode } from "@/lib/promotion-rules";

/**
 * What the till matches a typed coupon code against (review #3): sha256 of
 * "<tenantId>:<CODE>", CODE normalised. Coupons are sent to the till with this
 * hash in place of the code, so its cache is not a readable list of every live
 * code. Must match `apps/pos/electron/_offline/coupon-hash.ts` — both tests pin
 * the same vector.
 */
export function couponCodeHash(tenantId: string, code: string): string {
  return createHash("sha256").update(`${tenantId}:${normalizeCouponCode(code)}`).digest("hex");
}
