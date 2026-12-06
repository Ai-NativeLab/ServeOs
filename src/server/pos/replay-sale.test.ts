import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { orders, orderItems } from "@/server/ordering/schema";
import { BranchNotAcceptingOrdersError, OrderValidationError, OutOfStockError, TotalMismatchError } from "@/server/ordering/errors";
import { getCheckoutPricing, setServiceChargeRate, setVatRate } from "@/server/tenancy/settings";
import { computeCartTotals, computeOrderTotals, computeOrderTotalsAsOlderTills } from "@/lib/order-totals";
import { issueRefund } from "./refund";
import { refunds } from "./refund-schema";
import { buildXReport } from "@/server/analytics/pos-reports";
import { products } from "@/server/catalog/schema";
import { updateProduct } from "@/server/catalog/service";
import { updateBranchOrdering } from "@/server/branches/service";
import { wallClock } from "@/server/branches/slots";
import { deactivateStaff } from "@/server/auth/staff";
import { auditEvents } from "@/server/audit/schema";
import { posAdjustmentEvents } from "./tender-schema";
import { recordSale } from "./record-sale";
import { seedPosContext, openShiftForCtx } from "./test-helpers";

const past = new Date(Date.now() - 60 * 60 * 1000);

/** A Date instance that falls on `targetDay` (0=Sun…6=Sat) in Africa/Cairo —
 *  the tenant default timezone — regardless of the real day the suite runs
 *  on. Used to prove occurredAt, not replay time, governs opening hours. */
function dateOnCairoWeekday(targetDay: number): Date {
  let d = new Date();
  for (let i = 0; i < 8; i++) {
    if (wallClock(d, "Africa/Cairo").day === targetDay) return d;
    d = new Date(d.getTime() + 24 * 60 * 60 * 1000);
  }
  throw new Error("unreachable");
}

describe("recordSale — till-wins replay", () => {
  it("keeps the till's total after a server-side price change, and writes a drift audit event", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    await openShiftForCtx(ctx);

    // The price moves AFTER the till rang the sale, before this event replays.
    await updateProduct(tenantId, productId, { basePrice: "150" });

    const res = await recordSale(ctx, {
      clientOrderId: "replay-drift-1",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total, // the till's own total, computed at 100/unit
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 100,
        }],
      },
    });

    // Till wins: the order carries the till's number, not the live 150.
    expect(res.total).toBe(total);
    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, res.orderId)));
    expect(order.total).toBe(String(total.toFixed(2)));

    const [item] = await withTenant(tenantId, (tx) =>
      tx.select().from(orderItems).where(eq(orderItems.orderId, res.orderId)));
    expect(Number(item.unitBasePrice)).toBe(100);
    expect(item.nameEn).toBe("Margherita");

    const [drift] = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(and(eq(auditEvents.action, "pos.replay.price_drift"), eq(auditEvents.entityId, res.orderId))));
    expect(drift).toBeDefined();
    const meta = drift.metadata as Record<string, unknown>;
    expect(Number(meta.serverTotal)).toBe(total);
    expect(Number(meta.expectedTotal)).toBe(total);
    expect(meta.missingEntities).toEqual([]);
  });

  it("ingests a sale whose product was unpublished mid-outage, built from its snapshot", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    await openShiftForCtx(ctx);

    await updateProduct(tenantId, productId, { isPublished: false });

    const res = await recordSale(ctx, {
      clientOrderId: "replay-unpublished-1",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 100,
        }],
      },
    });

    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, res.orderId)));
    expect(order.id).toBeDefined();
    expect(order.total).toBe(String(total.toFixed(2)));

    const [drift] = await withTenant(tenantId, (tx) =>
      tx.select().from(auditEvents).where(and(eq(auditEvents.action, "pos.replay.price_drift"), eq(auditEvents.entityId, res.orderId))));
    expect(drift).toBeDefined();
    const meta = drift.metadata as { missingEntities: Array<{ productId: string; reason: string }> };
    expect(meta.missingEntities).toHaveLength(1);
    expect(meta.missingEntities[0].productId).toBe(productId);
    expect(meta.missingEntities[0].reason).toBe("product unavailable");
  });

  it("ingests a replay whose occurredAt was inside opening hours, replayed outside them, and placedAt equals occurredAt", async () => {
    const { ctx, tenantId, branchId, productId, total } = await seedPosContext("owner");
    await openShiftForCtx(ctx);

    const todayCairo = wallClock(new Date(), "Africa/Cairo").day;
    const allowedDay = (todayCairo + 3) % 7;
    await updateBranchOrdering(tenantId, branchId, {
      acceptingOrders: true,
      openingHours: [{ day: allowedDay, open: "00:00", close: "00:00", closed: false }], // 24h on allowedDay only
    });
    const occurredAt = dateOnCairoWeekday(allowedDay);

    // Sanity: right now, under these hours, a live sale is refused.
    await expect(recordSale(ctx, {
      clientOrderId: "hours-live",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
    })).rejects.toThrow(BranchNotAcceptingOrdersError);

    const res = await recordSale(ctx, {
      clientOrderId: "hours-replay",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
      replay: {
        occurredAt,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 100,
        }],
      },
    });

    const [order] = await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, res.orderId)));
    expect(order.placedAt.getTime()).toBe(occurredAt.getTime());
  });

  it("records a discounted replay's authorizer as the offline manager — pos:sell-only actor, no grant token", async () => {
    const { ctx, productId, managerId, tenantId } = await seedPosContext("staff");
    expect(ctx.permissions).not.toContain("pos:discount");

    const pricing = await getCheckoutPricing(tenantId);
    const expectedTotal = computeCartTotals(pricing, [{ unitPrice: 100, quantity: 1, discountAmount: 10 }], 0).total;

    const res = await recordSale(ctx, {
      clientOrderId: "replay-discount-1",
      lines: [{ productId, quantity: 1, selectedOptionIds: [], discountAmount: 10, discountReason: "promo" }],
      expectedTotal,
      payments: [],
      authorizedByUserId: managerId,
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 90, discountAmount: 10,
        }],
      },
    });

    const [ev] = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(posAdjustmentEvents).where(eq(posAdjustmentEvents.orderId, res.orderId)));
    expect(ev.type).toBe("line_discount");
    expect(ev.authorizedByUserId).toBe(managerId);
    expect(ev.byUserId).toBe(ctx.cashierUserId);
  });

  it("flags, but does not reject, a discount authorizer deactivated since the outage", async () => {
    const { ctx, productId, managerId, tenantId } = await seedPosContext("staff");
    await deactivateStaff(tenantId, managerId);

    const pricing = await getCheckoutPricing(tenantId);
    const expectedTotal = computeCartTotals(pricing, [{ unitPrice: 100, quantity: 1, discountAmount: 10 }], 0).total;

    const res = await recordSale(ctx, {
      clientOrderId: "replay-discount-deactivated",
      lines: [{ productId, quantity: 1, selectedOptionIds: [], discountAmount: 10, discountReason: "promo" }],
      expectedTotal,
      payments: [],
      authorizedByUserId: managerId,
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 90, discountAmount: 10,
        }],
      },
    });

    const [ev] = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(posAdjustmentEvents).where(eq(posAdjustmentEvents.orderId, res.orderId)));
    expect(ev.authorizedByUserId).toBe(managerId); // authorized, not rejected

    const [auditRow] = await withTenant(ctx.tenantId, (tx) =>
      tx.select().from(auditEvents).where(and(eq(auditEvents.action, "discount.line_applied"), eq(auditEvents.entityId, res.orderId))));
    expect((auditRow.metadata as Record<string, unknown>).authorizerDeactivated).toBe(true);
  });

  it("rejects a replayed discount whose authorizedByUserId names no one in this tenant", async () => {
    const { ctx, productId, tenantId } = await seedPosContext("staff");
    const pricing = await getCheckoutPricing(tenantId);
    const expectedTotal = computeCartTotals(pricing, [{ unitPrice: 100, quantity: 1, discountAmount: 10 }], 0).total;

    await expect(recordSale(ctx, {
      clientOrderId: "replay-discount-bad-authorizer",
      lines: [{ productId, quantity: 1, selectedOptionIds: [], discountAmount: 10, discountReason: "promo" }],
      expectedTotal,
      payments: [],
      authorizedByUserId: crypto.randomUUID(),
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 90, discountAmount: 10,
        }],
      },
    })).rejects.toThrow(/discount/i);
  });
});

describe("recordSale — live sales are unaffected by the replay path", () => {
  it("still 409s a stale total, writing nothing", async () => {
    const { ctx, productId, total } = await seedPosContext("owner");
    await openShiftForCtx(ctx);
    await expect(recordSale(ctx, {
      clientOrderId: "live-mismatch",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total > 1 ? 1 : total + 1, // deliberately wrong
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
    })).rejects.toThrow(TotalMismatchError);

    const written = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders));
    expect(written).toHaveLength(0);
  });

  it("still throws on an unpublished product — no snapshot fallback without replay", async () => {
    const { ctx, productId, tenantId, total } = await seedPosContext("owner");
    await updateProduct(tenantId, productId, { isPublished: false });

    await expect(recordSale(ctx, {
      clientOrderId: "live-unpublished",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [],
    })).rejects.toThrow(OrderValidationError);

    const written = await withTenant(ctx.tenantId, (tx) => tx.select().from(orders));
    expect(written).toHaveLength(0);
  });

  // C1 (PR #187 review): stock hitting zero while the till was offline must
  // not veto the replay — the sale physically happened. The gate honours
  // allowNegative, which replay forces true.
  it("records an out-of-stock sale during replay instead of refusing it", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner");
    await openShiftForCtx(ctx);

    await updateProduct(tenantId, productId, { trackStock: true });
    await withTenant(tenantId, (tx) =>
      tx.update(products).set({ stockQuantity: 0 }).where(eq(products.id, productId)),
    );

    const res = await recordSale(ctx, {
      clientOrderId: "replay-oos-1",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 100,
        }],
      },
    });

    expect(res.total).toBe(total);
    const written = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(written).toHaveLength(1);
  });

  // #187 follow-up: the restaurant fixture above cannot catch a deleted replay
  // override — restaurants default allowNegative=true, so the gate is open for
  // them either way. A RETAIL tenant (allowNegative=false) isolates it: the
  // same zero-stock sale must refuse live and record on replay.
  it("a retail tenant at zero stock refuses the live sale but records the replay", async () => {
    const { ctx, tenantId, productId, total } = await seedPosContext("owner", {
      vertical: "retail", trackStock: true, stockQuantity: 0,
    });
    await openShiftForCtx(ctx);

    await expect(recordSale(ctx, {
      clientOrderId: "retail-oos-live",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
    })).rejects.toThrow(OutOfStockError);

    const res = await recordSale(ctx, {
      clientOrderId: "retail-oos-replay",
      lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: total,
      payments: [{ clientPaymentId: "p2", method: "cash", amount: total, tenderedAmount: total }],
      replay: {
        occurredAt: past,
        lineSnapshots: [{
          productId, productNameEn: "Margherita", productNameAr: "مارجريتا",
          unitPrice: 100, quantity: 1, lineTotal: 100,
        }],
      },
    });

    expect(res.total).toBe(total);
    const written = await withTenant(tenantId, (tx) => tx.select().from(orders));
    expect(written).toHaveLength(1);
  });
});

/**
 * A till on a build older than the half-up rounding fix computes VAT and
 * service charge with the old float arithmetic, offline, and the customer pays
 * THAT total. On replay the server's own arithmetic can be one cent higher (only
 * on an exact half-cent tie). The till's figures stand: they are what was paid
 * and what is in the drawer.
 */
describe("recordSale — replay from a till that still rounds the old way", () => {
  async function replayOf(
    s: Awaited<ReturnType<typeof seedPosContext>>, unitPrice: number, tillTotal: number, id: string, occurredAt: Date = past,
  ) {
    return recordSale(s.ctx, {
      clientOrderId: id,
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: tillTotal,
      payments: [{ clientPaymentId: `${id}-p`, method: "cash", amount: tillTotal, tenderedAmount: tillTotal }],
      replay: {
        occurredAt,
        lineSnapshots: [{ productId: s.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice, quantity: 1, lineTotal: unitPrice }],
      },
    });
  }
  const orderOf = async (tenantId: string, orderId: string) =>
    (await withTenant(tenantId, (tx) => tx.select().from(orders).where(eq(orders.id, orderId))))[0];
  const eventsOf = async (tenantId: string, orderId: string) =>
    (await withTenant(tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.entityId, orderId))))
      .map((event) => event.action).filter((action) => action.startsWith("pos.replay."));

  it("keeps the till's total at 15% VAT — stored, paid in full, and not reported as price drift", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await updateProduct(s.tenantId, s.productId, { basePrice: "1.5" });
    // 15% of 1.50: the old till says 0.22 (total 1.72); the server now says 0.23 (1.73).
    const res = await replayOf(s, 1.5, 1.72, "old-rounding-15");

    expect(res.total).toBe(1.72);
    expect(res.paymentStatus).toBe("paid");
    expect(await orderOf(s.tenantId, res.orderId)).toMatchObject({
      total: "1.72", vatAmount: "0.22", subtotal: "1.50", paymentStatus: "paid",
    });
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.rounding_accepted"]);
    const [event] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, res.orderId), eq(auditEvents.action, "pos.replay.rounding_accepted"))));
    expect(event.metadata).toMatchObject({ tillTotal: "1.72", serverTotal: "1.73" });
  });

  it("keeps the till's figures when the cent comes from the service charge", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setServiceChargeRate(s.tenantId, 10);
    const pricing = await getCheckoutPricing(s.tenantId);
    // The first price at which the two arithmetics disagree for this tenant's rates.
    let cents = 1;
    while (computeOrderTotals(pricing, cents / 100, 0).total === computeOrderTotalsAsOlderTills(pricing, cents / 100, 0).total) cents++;
    const price = cents / 100;
    const till = computeOrderTotalsAsOlderTills(pricing, price, 0);
    await updateProduct(s.tenantId, s.productId, { basePrice: String(price) });

    const res = await replayOf(s, price, till.total, "old-rounding-service");
    expect(res.paymentStatus).toBe("paid");
    const order = await orderOf(s.tenantId, res.orderId);
    expect(Number(order.total)).toBe(till.total);
    expect(Number(order.serviceChargeAmount)).toBe(till.serviceChargeAmount);
    expect(Number(order.vatAmount)).toBe(till.vatAmount);
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.rounding_accepted"]);
  });

  it("keeps the till's figures when the service charge and the VAT each round a cent apart — two steps, two cents", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await setServiceChargeRate(s.tenantId, 10);
    await updateProduct(s.tenantId, s.productId, { basePrice: "40.15" });
    // Old till: charge 4.01, VAT 6.62, total 50.78. Server now: 4.02, 6.63, 50.80.
    const res = await replayOf(s, 40.15, 50.78, "old-rounding-two-steps");

    expect(res.total).toBe(50.78);
    expect(res.paymentStatus).toBe("paid");
    expect(await orderOf(s.tenantId, res.orderId)).toMatchObject({
      total: "50.78", serviceChargeAmount: "4.01", vatAmount: "6.62", subtotal: "40.15", paymentStatus: "paid",
    });
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.rounding_accepted"]);
    const [event] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, res.orderId), eq(auditEvents.action, "pos.replay.rounding_accepted"))));
    expect(event.metadata).toMatchObject({ tillTotal: "50.78", serverTotal: "50.80" });
  });

  it("does not accept a two-cent difference that the old rounding does not explain", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await setServiceChargeRate(s.tenantId, 10);
    // 100.00 + 10.00 + 16.50 is 126.50 in both arithmetics; 126.48 is not a rounding artefact.
    const res = await replayOf(s, 100, 126.48, "not-rounding-two-cents");
    expect(res.total).toBe(126.5);
    expect(res.paymentStatus).toBe("partially_paid");
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.price_drift"]);
  });

  it("does not accept two cents when only VAT is charged — one rounding step never explains it", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await updateProduct(s.tenantId, s.productId, { basePrice: "1.5" });
    // The old till would have said 1.72; 1.71 is two cents under the server's 1.73.
    const res = await replayOf(s, 1.5, 1.71, "not-rounding-vat-only");
    expect(res.total).toBe(1.73);
    expect(res.paymentStatus).toBe("partially_paid");
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.price_drift"]);
  });

  it("refunds such a sale in full against the stored figures", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await updateProduct(s.tenantId, s.productId, { basePrice: "1.5" });
    const res = await replayOf(s, 1.5, 1.72, "old-rounding-refund");
    const refund = await issueRefund(
      { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      { orderId: res.orderId, kind: "full", lines: [], payments: [{ method: "cash", amount: 1.72 }], reasonCode: "customer_changed_mind", clientRefundId: "old-rounding-r1" },
    );
    expect(refund.paymentStatus).toBe("refunded");
    expect(refund.totalAmount).toBe(1.72);
    // The VAT taken back is the VAT that was stored for the sale — the till's
    // 0.22, not the 0.23 the server would have charged.
    const [stored] = await withTenant(s.tenantId, (tx) => tx.select().from(refunds).where(eq(refunds.id, refund.refundId)));
    expect(stored).toMatchObject({ totalAmount: "1.72", vatAmount: "0.22" });
  });

  it("leaves the day's report balanced — sales are what the till took", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await updateProduct(s.tenantId, s.productId, { basePrice: "1.5" });
    await replayOf(s, 1.5, 1.72, "old-rounding-report", new Date(Date.now() - 1000));
    const report = await buildXReport(s.ctx);
    expect(report).toMatchObject({ orderCount: 1, grossSales: 1.72 });
    expect(report.tenders).toEqual([{ method: "cash", amount: 1.72, count: 1 }]);
  });

  it("still treats a larger difference as price drift, exactly as before", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    await updateProduct(s.tenantId, s.productId, { basePrice: "1.5" });
    const res = await replayOf(s, 1.5, 1.7, "not-rounding-big");
    expect(res.total).toBe(1.73);
    expect(res.paymentStatus).toBe("partially_paid");
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.price_drift"]);
  });

  it("does not accept a one-cent difference that the old rounding does not explain", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    await setVatRate(s.tenantId, 15);
    // 100.00 at 15% is 115.00 in both arithmetics; a till saying 114.99 is not a rounding artefact.
    const res = await replayOf(s, 100, 114.99, "not-rounding-cent");
    expect(res.total).toBe(115);
    expect(res.paymentStatus).toBe("partially_paid");
    expect(await eventsOf(s.tenantId, res.orderId)).toEqual(["pos.replay.price_drift"]);
  });
});
