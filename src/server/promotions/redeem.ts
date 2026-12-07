import { and, eq, isNull, or, sql, count } from "drizzle-orm";
import type { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import type { AuditActorType } from "@/server/audit/canonical";
import type { AppliedPromotion } from "@/lib/promotions";
import { phoneKey } from "@/lib/phone";
import { promotions, orderPromotions, orderItemPromotions } from "./schema";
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
  /** What the server would have applied at the sale's time, for a replay —
   *  any difference from `applied` is flagged, never acted on. */
  serverView?: AppliedPromotion[];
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
    // A replayed promotion may have been deleted since the sale: it is still
    // recorded (by code and name), with no row to count against.
    const [live] = await tx.select({
      id: promotions.id, perCustomerLimit: promotions.perCustomerLimit, usageLimit: promotions.usageLimit,
    }).from(promotions).where(and(eq(promotions.id, p.promotionId), isNull(promotions.deletedAt))).limit(1);

    if (live) {
      const claimed = await tx.update(promotions)
        .set({ usageCount: sql`${promotions.usageCount} + 1` })
        .where(and(
          eq(promotions.id, live.id),
          sql`(${promotions.usageLimit} IS NULL OR ${promotions.usageCount} < ${promotions.usageLimit})`,
        ))
        .returning({ usageCount: promotions.usageCount });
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
          .where(and(eq(orderPromotions.promotionId, live.id), or(...who)));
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
        metadata: { promotionId: p.promotionId, code: p.code, usageLimit: live?.usageLimit ?? null, perCustomerLimit: live?.perCustomerLimit ?? null },
        actorType: input.audit.actorType,
      }, tx);
    }
  }

  if (input.replay && input.serverView) {
    const key = (list: AppliedPromotion[]) => list.map((p) => `${p.promotionId}:${money2(p.lineDiscount)}:${money2(p.deliveryDiscount)}`).sort().join("|");
    if (key(input.serverView) !== key(input.applied)) {
      await recordAuditEvent(auditCtx, {
        action: "promotion.replay_drift", entityType: "order", entityId: input.orderId,
        summary: `Offline sale #${input.orderNumber} carried promotions the server would not have applied as rung`,
        metadata: {
          till: input.applied.map((p) => ({ promotionId: p.promotionId, code: p.code, lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount) })),
          server: input.serverView.map((p) => ({ promotionId: p.promotionId, code: p.code, lineDiscount: money2(p.lineDiscount), deliveryDiscount: money2(p.deliveryDiscount) })),
        },
        actorType: input.audit.actorType,
      }, tx);
    }
  }
}
