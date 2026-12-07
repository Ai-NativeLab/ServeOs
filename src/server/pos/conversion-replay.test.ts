import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createPromotion, tillPromotions } from "@/server/promotions/service";
import { orderPromotions } from "@/server/promotions/schema";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCheckoutTotals, type CheckoutLine } from "@/lib/order-totals";
import { ingestEvents, type SyncEvent } from "./sync-ingest";
import { seedPosContext, openShiftForCtx } from "./test-helpers";
import type { PosCashierContext } from "./require-cashier";

// Conversion spec §2–§3: an offline till computes quantity offers and bundles
// with the same pure code, and the replay lands on the same money.

function saleEvent(ctx: PosCashierContext, shiftId: string, payload: Record<string, unknown>): SyncEvent {
  return {
    eventId: crypto.randomUUID(), deviceId: ctx.deviceId, seq: 1, type: "sale.recorded",
    occurredAt: new Date(Date.now() - 60_000).toISOString(), actorUserId: ctx.cashierUserId,
    payload: { shiftId, ...payload },
  } as SyncEvent;
}

/** What the till does offline: the cached rules, its own lines, the shared evaluator. */
async function tillTotals(tenantId: string, branchId: string, lines: CheckoutLine[]) {
  const { promotions } = await tillPromotions(tenantId, branchId);
  return computeCheckoutTotals({
    pricing: await getCheckoutPricing(tenantId), lines, rules: promotions,
    context: { now: new Date(Date.now() - 60_000), timeZone: "Africa/Cairo", channel: "pos", branchId: "", deliveryFee: 0, couponCode: null },
  });
}

async function auditActions(tenantId: string) {
  return (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
}

describe("offline replay of a quantity offer", () => {
  it("the server records the till's tier discount and total, with no drift", async () => {
    const { ctx, tenantId, branchId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const offer = await createPromotion(tenantId, {
      nameEn: "Three for less", type: "quantity_tiers", productIds: [productId], channels: ["pos"],
      tiers: [{ minQuantity: 2, kind: "unit_price", value: "95" }, { minQuantity: 3, kind: "unit_price", value: "90" }],
    }, { fingerprint: emptyFingerprint() });

    const till = await tillTotals(tenantId, branchId, [{ productId, unitPrice: 100, quantity: 3 }]);
    expect(till.promotions.applied.map((a) => [a.promotionId, a.lineDiscount])).toEqual([[offer.id, 30]]);

    const [res] = await ingestEvents(
      { deviceId: ctx.deviceId, tenantId, branchId, createdByUserId: ctx.cashierUserId },
      [saleEvent(ctx, shift.id, {
        clientOrderId: "qty-offline-1",
        lines: [{ productId, quantity: 3, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 3, lineTotal: 300 }],
        appliedPromotions: till.promotions.applied,
        expectedTotal: till.total,
        payments: [{ clientPaymentId: "p1", method: "cash", amount: till.total, tenderedAmount: till.total }],
      })],
    );
    expect(res.status).toBe("applied");
    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(Number(order.total)).toBe(till.total);
    const [item] = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)));
    expect([item.discountAmount, item.lineTotal]).toEqual(["30.00", "270.00"]);
    const [rec] = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, order.id)));
    expect(rec).toMatchObject({ promotionId: offer.id, type: "quantity_tiers", lineDiscount: "30.00" });
    const actions = await auditActions(tenantId);
    expect(actions).not.toContain("promotion.replay_drift");
    expect(actions).not.toContain("pos.replay.price_drift");
  });
});
