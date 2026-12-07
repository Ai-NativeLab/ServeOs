import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createPromotion } from "@/server/promotions/service";
import { promotions, orderPromotions } from "@/server/promotions/schema";
import { ingestEvents, type SyncEvent } from "./sync-ingest";
import { seedPosContext, openShiftForCtx } from "./test-helpers";
import type { PosCashierContext } from "./require-cashier";

function saleEvent(ctx: PosCashierContext, shiftId: string, payload: Record<string, unknown>): SyncEvent {
  return {
    eventId: crypto.randomUUID(), deviceId: ctx.deviceId, seq: 1, type: "sale.recorded",
    occurredAt: new Date(Date.now() - 60_000).toISOString(), actorUserId: ctx.cashierUserId,
    payload: { shiftId, ...payload },
  } as SyncEvent;
}

describe("offline till sale with a coupon (#225)", () => {
  it("is accepted as rung when the coupon ran out meanwhile, and the overrun is audited", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const promo = await createPromotion(tenantId, { nameEn: "Last one", code: "LAST", type: "fixed", value: "10", usageLimit: 1, channels: ["pos"] }, { fingerprint: emptyFingerprint() });
    // Someone else took the last use online while this till was offline.
    await withTenant(tenantId, (tx) => tx.update(promotions).set({ usageCount: 1 }).where(eq(promotions.id, promo.id)));

    const [order0] = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(order0).toBeUndefined();

    const results = await ingestEvents(
      { deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId },
      [saleEvent(ctx, shift.id, {
        clientOrderId: "coupon-offline-1",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        couponCode: "LAST",
        appliedPromotions: [{ promotionId: promo.id, code: "LAST", nameEn: "Last one", nameAr: "", type: "fixed", lineAmounts: [10], deliveryDiscount: 0 }],
        expectedTotal: 90,
        payments: [{ clientPaymentId: "p1", method: "cash", amount: 90, tenderedAmount: 90 }],
      })],
    );
    expect(results[0].status).toBe("applied");

    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders));
    const [item] = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)));
    expect(item.discountAmount).toBe("10.00");
    expect(item.lineTotal).toBe("90.00");
    const [rec] = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions).where(eq(orderPromotions.orderId, order.id)));
    expect(rec).toMatchObject({ code: "LAST", overLimit: true, lineDiscount: "10.00" });
    const [p] = await withTenant(tenantId, (tx) => tx.select().from(promotions).where(eq(promotions.id, promo.id)));
    expect(p.usageCount).toBe(2);
    const actions = (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.limit_overrun");
  });

  it("a malformed promotions payload never refuses the sale", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const results = await ingestEvents(
      { deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId },
      [saleEvent(ctx, shift.id, {
        clientOrderId: "coupon-offline-bad",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        appliedPromotions: [{ nonsense: true }, "x"],
        expectedTotal: total,
        payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
      })],
    );
    expect(results[0].status).toBe("applied");
  });
});
