import { withTenant } from "@/db/with-tenant";
import { RATE_RULES } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import type { PromotionRule } from "@/lib/promotion-rules";
import { lookupCoupon } from "./service";
import type { CouponRejection } from "./errors";

/** The rate ledger's target for coupon checks: one per store, so the target
 *  rule caps the store's checks from every address together. */
export const STORE_TARGET = "coupon-check:store";

export type StorefrontCouponCheck =
  | { ok: true; rule: PromotionRule }
  | { ok: false; reason: CouponRejection | "too_many_attempts" };

/**
 * The storefront's "Apply" button (spec §10, review #6) — the one place a
 * stranger can try codes. Every try counts in the customer rate ledger, by
 * client address and for the store as a whole, BEFORE the code is looked at,
 * so a guess costs the same whether or not it hits.
 *
 * And a miss says nothing: a code that does not exist, is paused, or is not
 * for this store's online channel or branch all answer `invalid`. Only a code
 * this shopper could actually use here learns why it cannot be used now
 * (expired, not yet started, used up) — what a real holder needs to know.
 */
export async function checkStorefrontCoupon(
  tenantId: string,
  input: { code: string; branchId: string; ip: string | null; timeZone: string; now?: Date },
): Promise<StorefrontCouponCheck> {
  const now = input.now ?? new Date();
  const attempt: RateSubject = { tenantId, kind: "coupon_check", ip: input.ip, target: STORE_TARGET, customerId: null, now };
  const allowed = await withTenant(tenantId, async (tx) => {
    await lockRateLimits(tx, tenantId);
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.coupon_check))) return false;
    await recordRateEvent(tx, attempt);
    return true;
  });
  if (!allowed) return { ok: false, reason: "too_many_attempts" };

  const found = await lookupCoupon(tenantId, input.code, { channel: "web", branchId: input.branchId, now, timeZone: input.timeZone });
  if (found.ok) return found;
  // `not_applicable` here can only mean "not for this channel, branch or
  // hour" — nothing about the cart is judged yet — so it reads as unknown.
  return { ok: false, reason: found.reason === "not_applicable" ? "invalid" : found.reason };
}
