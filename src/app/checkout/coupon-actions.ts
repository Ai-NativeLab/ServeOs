"use server";
import { headers } from "next/headers";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { checkStorefrontCoupon, loadPromotionRules, type StorefrontCouponCheck } from "@/server/promotions";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { isUuid } from "@/lib/uuid";
import type { PromotionRule } from "@/lib/promotion-rules";

export type CouponCheck = StorefrontCouponCheck;

/**
 * The checkout's "Apply" button (spec §10). It says whether a code
 * is live for this store, branch and moment, and hands back the rule so the
 * browser computes the discount with the same evaluator placeOrder runs. The
 * cart-dependent checks (minimum, scope) happen in that evaluation, and every
 * one of them is repeated at placement — nothing here is trusted later.
 *
 * The store comes from the storefront host when there is one; the `slug`
 * argument is the same fallback `/api/orders` accepts (a checkout opened as
 * `/checkout?slug=…`).
 */
export async function checkCouponAction(input: { slug: string; branchId: string; code: string }): Promise<CouponCheck> {
  const h = await headers();
  const slug = h.get("x-tenant-slug") ?? input.slug;
  if (!slug || !isUuid(input.branchId) || typeof input.code !== "string") return { ok: false, reason: "invalid" };
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return { ok: false, reason: "invalid" };
  // Rate-limited per client address and per store; a miss never says
  // whether the code exists (review #6).
  return checkStorefrontCoupon(tenant.id, {
    code: input.code.slice(0, 64), branchId: input.branchId, ip: headersFingerprint(h).ip, timeZone: tenant.timezone,
  });
}

/**
 * The automatic offers live for this store and branch right now — what the
 * checkout page was rendered with, fetched again after the server answers
 * `promotion_changed`, so the shopper sees the refreshed total instead of
 * resubmitting the stale one.
 */
export async function checkoutOffersAction(input: { slug: string; branchId: string }): Promise<PromotionRule[]> {
  const slug = (await headers()).get("x-tenant-slug") ?? input.slug;
  if (!slug || !isUuid(input.branchId)) return [];
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return [];
  return loadPromotionRules(tenant.id, { channel: "web", branchId: input.branchId });
}
