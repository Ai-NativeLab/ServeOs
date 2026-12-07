/**
 * The exit or idle offer (conversion spec §5, review #237). The checkout page
 * renders the merchant's message only; the coupon code stays on the server
 * until the offer actually fires, when the browser asks for it once, keyed by
 * its checkout session and rate-limited — so the code is not sitting in the
 * page data for anyone who opens the checkout to read.
 */
import { withTenant } from "@/db/with-tenant";
import { RATE_RULES } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { isUuid } from "@/lib/uuid";
import { getConversionSettings, isOfferCouponLive } from "./settings";

export type ExitOfferView = { messageEn: string; messageAr: string };

/** What the checkout page renders: the message, or null when the offer is
 *  off or its coupon is not live right now. Never the code. */
export async function exitOfferForCheckout(tenantId: string, branchId: string, now = new Date()): Promise<ExitOfferView | null> {
  const { exitOffer } = await getConversionSettings(tenantId);
  if (!exitOffer.enabled || !exitOffer.couponCode) return null;
  if (!(await isOfferCouponLive(tenantId, exitOffer.couponCode, branchId, now))) return null;
  return { messageEn: exitOffer.messageEn, messageAr: exitOffer.messageAr };
}

export type ExitOfferReveal = { ok: true; code: string } | { ok: false; reason: "unavailable" | "too_many_attempts" | "invalid" };

/**
 * The code, for a checkout session whose exit offer just fired. Every ask
 * counts in the rate ledger (per session, per client address) before the
 * offer is looked at.
 */
export async function revealExitOffer(
  tenantId: string, input: { branchId: string; session: string; ip: string | null; now?: Date },
): Promise<ExitOfferReveal> {
  if (!isUuid(input.branchId) || typeof input.session !== "string" || input.session.length < 16 || input.session.length > 64) {
    return { ok: false, reason: "invalid" };
  }
  const now = input.now ?? new Date();
  const attempt: RateSubject = {
    tenantId, kind: "exit_offer_reveal", ip: input.ip, target: `exit-offer:${input.session}`, customerId: null, now,
  };
  const allowed = await withTenant(tenantId, async (tx) => {
    await lockRateLimits(tx, tenantId);
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.exit_offer_reveal))) return false;
    await recordRateEvent(tx, attempt);
    return true;
  });
  if (!allowed) return { ok: false, reason: "too_many_attempts" };
  const { exitOffer } = await getConversionSettings(tenantId);
  if (!exitOffer.enabled || !exitOffer.couponCode) return { ok: false, reason: "unavailable" };
  if (!(await isOfferCouponLive(tenantId, exitOffer.couponCode, input.branchId, now))) return { ok: false, reason: "unavailable" };
  return { ok: true, code: exitOffer.couponCode };
}
