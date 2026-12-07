import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders } from "@/server/ordering/schema";
import { placeOrder } from "@/server/ordering/service";
import { createPromotion, claimCouponUse } from "@/server/promotions";
import { promotions, orderPromotions } from "@/server/promotions/schema";
import { ingestEvents, type SyncEvent } from "./sync-ingest";
import { seedPosContext, openShiftForCtx } from "./test-helpers";
import type { PosCashierContext } from "./require-cashier";

// Review #1: every till sale goes through the event log, so the limit has to
// be enforced BEFORE the sale — by a claim the online till takes when the
// cashier applies the code — not when the sale replays.

const audit = { fingerprint: emptyFingerprint() };
let seq = 0;

function saleEvent(ctx: PosCashierContext, shiftId: string, productId: string, extra: Record<string, unknown>): SyncEvent {
  seq += 1;
  return {
    eventId: crypto.randomUUID(), deviceId: ctx.deviceId, seq, type: "sale.recorded",
    occurredAt: new Date(Date.now() - 1_000).toISOString(), actorUserId: ctx.cashierUserId,
    payload: {
      shiftId, clientOrderId: crypto.randomUUID(),
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
      ...extra,
    },
  } as SyncEvent;
}

async function oneUseCode(tenantId: string, channels: ("pos" | "web")[] = ["pos"]) {
  return createPromotion(tenantId, { nameEn: "Hundred off", code: "ONEUSE10", type: "fixed", value: "10", usageLimit: 1, channels }, audit);
}

describe("online till: a coupon's use is claimed before the sale (review #1)", () => {
  it("refuses a second claim on a one-use code while the first is held", async () => {
    const { ctx, tenantId } = await seedPosContext("owner");
    await oneUseCode(tenantId);
    const first = await claimCouponUse(ctx, "oneuse10");
    expect(first.ok).toBe(true);
    const second = await claimCouponUse(ctx, "ONEUSE10");
    expect(second).toEqual({ ok: false, reason: "exhausted" });
  });

  it("ten sales in a shift give a one-use code away once, not ten times", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const promo = await oneUseCode(tenantId);
    let granted = 0;
    for (let i = 0; i < 10; i++) {
      const claim = await claimCouponUse(ctx, "ONEUSE10");
      if (!claim.ok) continue;
      granted += 1;
      const [res] = await ingestEvents(
        { deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId },
        [saleEvent(ctx, shift.id, productId, {
          couponCode: "ONEUSE10", couponClaimId: claim.claimId,
          appliedPromotions: [{ promotionId: promo.id, code: "ONEUSE10", nameEn: "Hundred off", nameAr: "", type: "fixed", lineAmounts: [10], deliveryDiscount: 0 }],
          expectedTotal: 90, payments: [{ clientPaymentId: `p${i}`, method: "card", amount: 90 }],
        })],
      );
      expect(res.status).toBe("applied");
    }
    expect(granted).toBe(1);
    const [p] = await withTenant(tenantId, (tx) => tx.select().from(promotions).where(eq(promotions.id, promo.id)));
    expect(p.usageCount).toBe(1);
    const [rec] = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions));
    expect(rec.overLimit).toBe(false);
    const actions = (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).not.toContain("promotion.limit_overrun");
  });

  it("a web order cannot take the use a till is holding", async () => {
    const { ctx, tenantId, branchId, productId } = await seedPosContext("owner");
    await oneUseCode(tenantId, ["pos", "web"]);
    expect((await claimCouponUse(ctx, "ONEUSE10")).ok).toBe(true);
    const err = await placeOrder(tenantId, {
      branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }], couponCode: "ONEUSE10",
    }).catch((e) => e);
    expect(err.code).toBe("coupon_exhausted");
    expect(await withTenant(tenantId, (tx) => tx.select().from(orders))).toHaveLength(0);
  });

  it("an expired hold stops counting", async () => {
    const { ctx, tenantId } = await seedPosContext("owner");
    await oneUseCode(tenantId);
    expect((await claimCouponUse(ctx, "ONEUSE10", new Date(Date.now() - 60 * 60_000))).ok).toBe(true);
    expect((await claimCouponUse(ctx, "ONEUSE10")).ok).toBe(true);
  });
});
