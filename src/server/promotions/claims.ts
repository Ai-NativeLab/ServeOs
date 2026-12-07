import { and, count, eq, gt, isNull, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { getTenantById } from "@/server/tenancy/service";
import { COUPON_CODE_PATTERN, normalizeCouponCode, type PromotionRule } from "@/lib/promotion-rules";
import { promotions, promotionClaims } from "./schema";
import { loadPromotionRulesTx, couponAvailability } from "./service";
import type { CouponRejection } from "./errors";

/**
 * How long a till's claim holds a use. Long enough for a cashier to finish
 * the sale (and for the sale to reach the server through the event log), short
 * enough that a code applied and then abandoned frees its use the same hour.
 */
export const CLAIM_TTL_MS = 15 * 60_000;

/** Who is claiming: the till and the cashier behind it (a POS cashier context). */
export type ClaimContext = {
  tenantId: string;
  branchId: string;
  deviceId: string;
  cashierUserId: string;
  fingerprint: AuditFingerprint;
};

export type CouponClaimResult =
  | { ok: true; claimId: string; expiresAt: Date; rule: PromotionRule }
  | { ok: false; reason: CouponRejection };

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * Uses of a promotion HELD by tills right now — unredeemed, unexpired claims.
 * They count against `usage_limit` exactly like uses (spec §8, review #1).
 */
export function heldClaimsSql(promotionId: unknown) {
  return sql`(SELECT count(*) FROM promotion_claims c WHERE c.promotion_id = ${promotionId} AND c.redeemed_at IS NULL AND c.expires_at > now())`;
}

async function heldClaims(tx: Tx, promotionId: string, now: Date): Promise<number> {
  const [row] = await tx.select({ n: count() }).from(promotionClaims).where(and(
    eq(promotionClaims.promotionId, promotionId), isNull(promotionClaims.redeemedAt), gt(promotionClaims.expiresAt, now),
  ));
  return Number(row?.n ?? 0);
}

/**
 * The online till's "Apply code" (review #1). Every till sale is recorded in
 * the device's event log first and replayed to the server, and a replay is
 * never refused — so a usage limit can only hold if it is checked BEFORE the
 * sale. This checks the code is live for the POS at this branch and that a use
 * is left (uses so far + uses other tills are holding), and holds one use for
 * this device for `CLAIM_TTL_MS`. The sale's replay redeems the claim
 * (`recordPromotionUses`), counting the use without re-checking the limit.
 *
 * Serialised on the promotion row (`FOR UPDATE`), the same lock placement's
 * conditional UPDATE takes, so a till and a web order racing for the last use
 * cannot both get it.
 */
export async function claimCouponUse(ctx: ClaimContext, rawCode: string, now = new Date()): Promise<CouponClaimResult> {
  const code = normalizeCouponCode(rawCode ?? "");
  if (!COUPON_CODE_PATTERN.test(code)) return { ok: false, reason: "invalid" };
  const tenant = await getTenantById(ctx.tenantId);
  const timeZone = tenant?.timezone ?? "Africa/Cairo";
  return withTenant(ctx.tenantId, async (tx) => {
    const rules = await loadPromotionRulesTx(tx, { couponCode: code });
    const rule = rules.find((r) => r.code === code);
    if (!rule) return { ok: false, reason: "invalid" } as const;
    const live = couponAvailability(rule, { channel: "pos", branchId: ctx.branchId, now, timeZone });
    if (!live.ok) return live;

    const [locked] = await tx.select({ usageLimit: promotions.usageLimit, usageCount: promotions.usageCount })
      .from(promotions).where(eq(promotions.id, rule.id)).for("update");
    if (!locked) return { ok: false, reason: "invalid" } as const;
    if (locked.usageLimit !== null && locked.usageCount + (await heldClaims(tx, rule.id, now)) >= locked.usageLimit) {
      return { ok: false, reason: "exhausted" } as const;
    }

    const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS);
    const [claim] = await tx.insert(promotionClaims).values({
      tenantId: ctx.tenantId, promotionId: rule.id, deviceId: ctx.deviceId, cashierUserId: ctx.cashierUserId, expiresAt,
    }).returning({ id: promotionClaims.id });
    await recordAuditEvent(
      { tenantId: ctx.tenantId, branchId: ctx.branchId, actorUserId: ctx.cashierUserId, fingerprint: ctx.fingerprint },
      {
        action: "promotion.claimed", entityType: "promotion", entityId: rule.id,
        summary: `Coupon ${code} held for a till sale`,
        metadata: { claimId: claim.id, code, deviceId: ctx.deviceId, expiresAt: expiresAt.toISOString() },
        actorType: "user",
      },
      tx,
    );
    return { ok: true, claimId: claim.id, expiresAt, rule } as const;
  });
}
