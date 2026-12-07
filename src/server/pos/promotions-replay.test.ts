import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { createPromotion, deletePromotion } from "@/server/promotions/service";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { recordSale } from "./record-sale";
import { PosForbiddenError } from "./errors";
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
    const promo = await createPromotion(tenantId, { nameEn: "Last one", code: "LASTONE", type: "fixed", value: "10", usageLimit: 1, channels: ["pos"] }, { fingerprint: emptyFingerprint() });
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
        couponCode: "LASTONE",
        appliedPromotions: [{ promotionId: promo.id, code: "LASTONE", nameEn: "Last one", nameAr: "", type: "fixed", lineAmounts: [10], deliveryDiscount: 0 }],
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
    expect(rec).toMatchObject({ code: "LASTONE", overLimit: true, lineDiscount: "10.00" });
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

// Review #3: the till's per-line amounts are a claim, not a fact. The server
// recomputes every claimed promotion from the real rule and the sale's lines.
describe("replay recomputes the till's promotions (review #3, #7)", () => {
  const line = (productId: string) => ({
    lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
    lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
  });
  const ingest = (ctx: PosCashierContext, tenantId: string, event: SyncEvent) =>
    ingestEvents({ deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId }, [event]);
  const claim = (promotionId: string, code: string | null, amount: number, type = "fixed") =>
    ({ promotionId, code, nameEn: "Claimed", nameAr: "", type, lineAmounts: [amount], deliveryDiscount: 0 });
  const auditOf = async (tenantId: string, action: string) =>
    (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).filter((e) => e.action === action);

  it("records an inflated claim at the server's amount and audits the drift", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const promo = await createPromotion(tenantId, { nameEn: "Ten off", code: "TENOFF", type: "fixed", value: "10", channels: ["pos"] }, { fingerprint: emptyFingerprint() });
    const [res] = await ingest(ctx, tenantId, saleEvent(ctx, shift.id, {
      clientOrderId: "inflated", ...line(productId), couponCode: "TENOFF",
      appliedPromotions: [claim(promo.id, "TENOFF", 60)],
      expectedTotal: 40, payments: [{ clientPaymentId: "p1", method: "card", amount: 40 }],
    }));
    expect(res.status).toBe("applied");
    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders));
    const [item] = await withTenant(tenantId, (tx) => tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)));
    expect(item.discountAmount).toBe("10.00");
    const [rec] = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions));
    expect(rec).toMatchObject({ promotionId: promo.id, lineDiscount: "10.00" });
    const [drift] = await auditOf(tenantId, "promotion.replay_drift");
    expect(drift.metadata).toMatchObject({ till: [{ lineDiscount: "60.00" }], server: [{ lineDiscount: "10.00" }] });
  });

  it("records a claim for a promotion that never existed at nothing, with drift", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const [res] = await ingest(ctx, tenantId, saleEvent(ctx, shift.id, {
      clientOrderId: "phantom", ...line(productId),
      appliedPromotions: [claim("00000000-0000-4000-8000-000000000000", null, 50, "percentage")],
      expectedTotal: total - 50, payments: [{ clientPaymentId: "p1", method: "card", amount: total - 50 }],
    }));
    expect(res.status).toBe("applied");
    const [item] = await withTenant(tenantId, (tx) => tx.select().from(orderItems));
    expect(item.discountAmount).toBe("0.00");
    expect(await withTenant(tenantId, (tx) => tx.select().from(orderPromotions))).toHaveLength(0);
    expect(await auditOf(tenantId, "promotion.replay_drift")).toHaveLength(1);
  });

  it("treats a promotion deleted since the sale as existing but ended (review #7)", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const promo = await createPromotion(tenantId, { nameEn: "Happy", type: "percentage", value: "20", channels: ["pos"] }, { fingerprint: emptyFingerprint() });
    await deletePromotion(tenantId, promo.id, { fingerprint: emptyFingerprint() });
    const [res] = await ingest(ctx, tenantId, saleEvent(ctx, shift.id, {
      clientOrderId: "deleted-since", ...line(productId),
      appliedPromotions: [claim(promo.id, null, 20, "percentage")],
      expectedTotal: 80, payments: [{ clientPaymentId: "p1", method: "card", amount: 80 }],
    }));
    expect(res.status).toBe("applied");
    const [rec] = await withTenant(tenantId, (tx) => tx.select().from(orderPromotions));
    expect(rec).toMatchObject({ promotionId: promo.id, lineDiscount: "20.00" });
    expect(await auditOf(tenantId, "promotion.replay_drift")).toHaveLength(0);
  });

  it("a promotion id that is not a UUID never fails the till's queue (review #7)", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const [res] = await ingest(ctx, tenantId, saleEvent(ctx, shift.id, {
      clientOrderId: "bad-id", ...line(productId),
      appliedPromotions: [claim("promo-1", "SAVE10", 10)],
      expectedTotal: total, payments: [{ clientPaymentId: "p1", method: "card", amount: total }],
    }));
    expect(res.status).toBe("applied");
  });
});

describe("a coupon needs pos:discount unless the merchant lets cashiers apply it (review #3)", () => {
  const code = (tenantId: string, cashierMayApply = false) =>
    createPromotion(tenantId, { nameEn: "Ten off", code: "TENOFF", type: "fixed", value: "10", channels: ["pos"], cashierMayApply }, { fingerprint: emptyFingerprint() });
  const liveSale = (productId: string, total: number) => ({
    clientOrderId: crypto.randomUUID(), lines: [{ productId, quantity: 1, selectedOptionIds: [] }], couponCode: "TENOFF",
    expectedTotal: total, payments: [{ clientPaymentId: "p1", method: "card" as const, amount: total }],
  });

  it("refuses a staff cashier's live coupon sale without a manager", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("staff");
    await code(tenantId);
    await expect(recordSale(ctx, liveSale(productId, 90))).rejects.toBeInstanceOf(PosForbiddenError);
    expect(await withTenant(tenantId, (tx) => tx.select().from(orders))).toHaveLength(0);
  });

  it("lets a staff cashier apply a coupon marked cashier-may-apply", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("staff");
    await code(tenantId, true);
    const pricing = await getCheckoutPricing(tenantId);
    const total = computeCartTotals(pricing, [{ unitPrice: 90, quantity: 1 }], 0).total;
    await expect(recordSale(ctx, liveSale(productId, total))).resolves.toMatchObject({ total });
  });

  it("flags, never refuses, a replayed coupon sale nobody authorised", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("staff");
    const shift = await openShiftForCtx(ctx).catch(() => null);
    const promo = await code(tenantId);
    const [res] = await ingestEvents(
      { deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId },
      [saleEvent(ctx, shift?.id ?? crypto.randomUUID(), {
        clientOrderId: "unauthorised",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        couponCode: "TENOFF",
        appliedPromotions: [{ promotionId: promo.id, code: "TENOFF", nameEn: "Ten off", nameAr: "", type: "fixed", lineAmounts: [10], deliveryDiscount: 0 }],
        expectedTotal: 90, payments: [{ clientPaymentId: "p1", method: "card", amount: 90 }],
      })],
    );
    expect(res.status).toBe("applied");
    const actions = (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).toContain("promotion.coupon_unauthorized");
  });

  it("a replayed coupon sale a manager authorised carries no flag", async () => {
    const { ctx, tenantId, productId, managerId } = await seedPosContext("staff");
    const promo = await code(tenantId);
    const event = saleEvent(ctx, crypto.randomUUID(), {
      clientOrderId: "authorised",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
      couponCode: "TENOFF",
      appliedPromotions: [{ promotionId: promo.id, code: "TENOFF", nameEn: "Ten off", nameAr: "", type: "fixed", lineAmounts: [10], deliveryDiscount: 0 }],
      expectedTotal: 90, payments: [{ clientPaymentId: "p1", method: "card", amount: 90 }],
    });
    const [res] = await ingestEvents(
      { deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId },
      [{ ...event, authorizedByUserId: managerId }],
    );
    expect(res.status).toBe("applied");
    const actions = (await withTenant(tenantId, (tx) => tx.select().from(auditEvents))).map((e) => e.action);
    expect(actions).not.toContain("promotion.coupon_unauthorized");
  });
});
