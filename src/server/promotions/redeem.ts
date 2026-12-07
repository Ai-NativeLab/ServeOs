import { and, eq, isNull, or, sql, count } from "drizzle-orm";
import type { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import type { AuditActorType } from "@/server/audit/canonical";
import type { AppliedPromotion } from "@/lib/promotions";
import { phoneKey } from "@/lib/phone";
import { promotions, orderPromotions, orderItemPromotions, promotionClaims } from "./schema";
import { heldClaimsSql } from "./claims";
import { CouponRejectedError, PromotionChangedError } from "./errors";

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

export type RecordPromotionUsesInput = {
  tenantId: string;
  branchId: string;
  orderId: string;
  orderNumber: number;
  /** Index-aligned with each promotion's `lineAmounts`. */
  orderItemIds: string[];
  applied: AppliedPromotion[];
  /** Who a per-customer limit counts against: the signed-in account and/or
   *  the order's normalised phone. Both null for a POS walk-in sale. */
  customerId: string | null;
  customerPhone: string | null;
  /** Offline replay: the customer already paid, so a limit reached meanwhile
   *  is recorded as an overrun, never refused (spec §9). */
  replay: boolean;
  /** The use an online till claimed for this sale's coupon before taking
   *  payment (review #1). Redeemed here — the use was already checked against
   *  the limit and held, so it is counted without a second check. Only the
   *  device that claimed it can redeem it, once. */
  claim?: { id: string; deviceId: string };
  /** What the till SAID it applied, for a replay. `applied` is the server's
   *  recomputation; any difference is audited as `promotion.replay_drift`. */
  tillClaims?: AppliedPromotion[];
  audit: { fingerprint: AuditFingerprint; actorUserId: string | null; actorType: AuditActorType };
};

const money2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/**
 * Claims each applied promotion's use and writes the order's promotion
 * record (spec §7–§8), on placeOrder's transaction. MUST run after the
 * per-tenant advisory lock, which already serialises placements; the
 * conditional UPDATE below is the atomic guard in its own right, so the
 * last use of a code can only ever be taken once.
 *
 * Throws (rolling the whole order back) when a live order loses the race:
 * `coupon_exhausted` for a code, `promotion_changed` for an automatic offer
 * (the shopper is shown the refreshed total). A replay never throws here.
 */
export async function recordPromotionUses(tx: Tx, input: RecordPromotionUsesInput): Promise<void> {
  const auditCtx = { tenantId: input.tenantId, branchId: input.branchId, actorUserId: input.audit.actorUserId, fingerprint: input.audit.fingerprint };

  for (const p of input.applied) {
    let overLimit = false;
    // A replayed promotion may have been deleted since the sale: it existed
    // when the sale was rung, so it is recorded against its row and its use
    // counted, like one that has simply ended (review #7).
    const [live] = await tx.select({
      id: promotions.id, perCustomerLimit: promotions.perCustomerLimit, usageLimit: promotions.usageLimit,
    }).from(promotions).where(and(
      eq(promotions.id, p.promotionId), input.replay ? undefined : isNull(promotions.deletedAt),
    )).limit(1);

    let claimOutcome: "redeemed" | "invalid" | null = null;
    if (live) {
      // A coupon an online till claimed: redeem the claim, then count the use
      // it was holding.
      if (input.replay && p.code && input.claim) {
        const redeemed = await tx.update(promotionClaims)
          .set({ redeemedAt: new Date(), redeemedOrderId: input.orderId })
          .where(and(
            eq(promotionClaims.id, input.claim.id), eq(promotionClaims.promotionId, live.id),
            eq(promotionClaims.deviceId, input.claim.deviceId), isNull(promotionClaims.redeemedAt),
          ))
          .returning({ id: promotionClaims.id });
        claimOutcome = redeemed.length > 0 ? "redeemed" : "invalid";
      }
      // Otherwise: a use is left only when the uses so far plus the uses
      // tills are holding stay under the limit.
      const claimed = claimOutcome === "redeemed"
        ? await tx.update(promotions).set({ usageCount: sql`${promotions.usageCount} + 1` })
          .where(eq(promotions.id, live.id)).returning({ usageCount: promotions.usageCount })
        : await tx.update(promotions)
          .set({ usageCount: sql`${promotions.usageCount} + 1` })
          .where(and(
            eq(promotions.id, live.id),
            sql`(${promotions.usageLimit} IS NULL OR ${promotions.usageCount} + ${heldClaimsSql(promotions.id)} < ${promotions.usageLimit})`,
          ))
          .returning({ usageCount: promotions.usageCount });
      // An expired claim redeemed after its use went elsewhere: honoured (the
      // customer paid), flagged.
      if (claimOutcome === "redeemed" && live.usageLimit !== null && claimed[0].usageCount > live.usageLimit) overLimit = true;
      if (claimed.length === 0) {
        if (!input.replay) {
          if (p.code) throw new CouponRejectedError("exhausted");
          throw new PromotionChangedError(0, 0);
        }
        overLimit = true;
        await tx.update(promotions).set({ usageCount: sql`${promotions.usageCount} + 1` }).where(eq(promotions.id, live.id));
      }

      // Per-customer limits are coupon-only (validated on save): the row lock
      // taken by the UPDATE above serialises two orders from one customer, so
      // this count sees every earlier committed use.
      if (live.perCustomerLimit !== null && (input.customerId || phoneKey(input.customerPhone))) {
        // One number however it was typed (01…, +20…, 0020…): compared on the
        // same key the customer directory groups guests by (migration 0059).
        const key = phoneKey(input.customerPhone);
        const who = [
          input.customerId ? eq(orderPromotions.customerId, input.customerId) : undefined,
          key ? sql`customer_phone_key(${orderPromotions.customerPhone}) = ${key}` : undefined,
        ].filter((c) => c !== undefined);
        const [{ n }] = await tx.select({ n: count() }).from(orderPromotions)
          .where(and(eq(orderPromotions.promotionId, live.id), isNull(orderPromotions.releasedAt), or(...who)));
        if (Number(n) >= live.perCustomerLimit) {
          if (!input.replay) throw new CouponRejectedError("exhausted");
          overLimit = true;
        }
      }
    }

    const [row] = await tx.insert(orderPromotions).values({
      tenantId: input.tenantId, orderId: input.orderId, promotionId: live?.id ?? null,
      code: p.code, nameEn: p.nameEn, nameAr: p.nameAr, type: p.type,
      lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount),
      customerId: input.customerId, customerPhone: input.customerPhone, overLimit,
    }).returning({ id: orderPromotions.id });

    const lineRows = p.lineAmounts
      .map((amount, i) => ({ amount, orderItemId: input.orderItemIds[i] }))
      .filter((l) => l.amount > 0 && l.orderItemId)
      .map((l) => ({ tenantId: input.tenantId, orderId: input.orderId, orderItemId: l.orderItemId, orderPromotionId: row.id, amount: money2(l.amount) }));
    if (lineRows.length > 0) await tx.insert(orderItemPromotions).values(lineRows);

    await recordAuditEvent(auditCtx, {
      action: "promotion.applied", entityType: "order", entityId: input.orderId,
      summary: `${p.code ? `Coupon ${p.code}` : `Offer "${p.nameEn}"`} applied to order #${input.orderNumber}`,
      metadata: {
        promotionId: live?.id ?? p.promotionId, code: p.code, type: p.type,
        lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount),
        ...(live ? {} : { promotionMissing: true }),
      },
      actorType: input.audit.actorType,
    }, tx);

    if (overLimit) {
      await recordAuditEvent(auditCtx, {
        action: "promotion.limit_overrun", entityType: "order", entityId: input.orderId,
        summary: `Offline sale #${input.orderNumber} used ${p.code ? `coupon ${p.code}` : `"${p.nameEn}"`} past its limit`,
        metadata: {
          promotionId: p.promotionId, code: p.code, usageLimit: live?.usageLimit ?? null, perCustomerLimit: live?.perCustomerLimit ?? null,
          // "redeemed": an online claim that expired before the sale synced;
          // "invalid": a claim id that is not this till's open claim; null:
          // the till was offline and never claimed.
          claim: claimOutcome,
        },
        actorType: input.audit.actorType,
      }, tx);
    }
  }

  if (input.replay && input.tillClaims) {
    const key = (list: AppliedPromotion[]) => list.map((p) => `${p.promotionId}:${money2(p.lineDiscount)}:${money2(p.deliveryDiscount)}`).sort().join("|");
    if (key(input.tillClaims) !== key(input.applied)) {
      await recordAuditEvent(auditCtx, {
        action: "promotion.replay_drift", entityType: "order", entityId: input.orderId,
        summary: `Till sale #${input.orderNumber} claimed promotion amounts the server does not agree with; recorded at the server's`,
        metadata: {
          till: input.tillClaims.map((p) => ({ promotionId: p.promotionId, code: p.code, lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount) })),
          server: input.applied.map((p) => ({ promotionId: p.promotionId, code: p.code, lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount) })),
        },
        actorType: input.audit.actorType,
      }, tx);
    }
  }
}

export type ReleasePromotionUsesInput = {
  tenantId: string;
  branchId: string;
  orderId: string;
  audit: { fingerprint: AuditFingerprint; actorUserId: string | null; actorType: AuditActorType };
};

/**
 * Gives back the uses an order took (review #5) — called when the order is
 * cancelled or rejected before fulfilment (a POS sale is voided the same
 * way), so a customer's one-use code is not lost to the merchant's action.
 * Each row is released once (`released_at`), which also takes it out of the
 * per-customer count. Refunds never call this: goods were handed over.
 * Runs on the transition's own transaction.
 */
export async function releasePromotionUses(tx: Tx, input: ReleasePromotionUsesInput): Promise<void> {
  const released = await tx.update(orderPromotions).set({ releasedAt: new Date() })
    .where(and(eq(orderPromotions.orderId, input.orderId), isNull(orderPromotions.releasedAt)))
    .returning();
  for (const row of released) {
    if (row.promotionId) {
      await tx.update(promotions).set({ usageCount: sql`GREATEST(${promotions.usageCount} - 1, 0)` })
        .where(eq(promotions.id, row.promotionId));
    }
    await recordAuditEvent(
      { tenantId: input.tenantId, branchId: input.branchId, actorUserId: input.audit.actorUserId, fingerprint: input.audit.fingerprint },
      {
        action: "promotion.use_released", entityType: "order", entityId: input.orderId,
        summary: `${row.code ? `Coupon ${row.code}` : `Offer "${row.nameEn}"`} use given back: the order was cancelled before fulfilment`,
        metadata: { promotionId: row.promotionId, code: row.code, orderPromotionId: row.id },
        actorType: input.audit.actorType,
      },
      tx,
    );
  }
}
