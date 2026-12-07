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
import { createProduct, getProduct, updateProduct, getPublishedMenu } from "@/server/catalog/service";
import { setBundleComponents } from "@/server/catalog/bundles";
import { orderItemBundles } from "@/server/ordering/schema";
import { getOrder } from "@/server/ordering/service";
import { buildReceipt } from "@/server/fiscal/build-document";
import { toWireReceipt, type WireContext } from "@/server/fiscal/eta-wire";
import type { ProductTaxCode } from "@/server/fiscal/schema";
import { orderPayments } from "./tender-schema";
import { refundLines } from "./refund-schema";
import { issueRefund } from "./refund";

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

// ── Bundles (conversion spec §3) ───────────────────────────────────────────

/** A POS tenant selling "Meal" (110) = Margherita (100) + Cola (20). */
async function seedBundle() {
  const s = await seedPosContext("owner");
  const shift = await openShiftForCtx(s.ctx);
  const pizza = await getProduct(s.tenantId, s.productId);
  const cola = await createProduct(s.tenantId, { nameEn: "Cola", nameAr: "كولا", basePrice: "20", categoryId: pizza.categoryId });
  await updateProduct(s.tenantId, cola.id, { isPublished: true });
  const meal = await createProduct(s.tenantId, { nameEn: "Meal", nameAr: "وجبة", basePrice: "110", categoryId: pizza.categoryId });
  await updateProduct(s.tenantId, meal.id, { isPublished: true });
  await setBundleComponents(s.tenantId, meal.id, [{ productId: s.productId, quantity: 1 }, { productId: cola.id, quantity: 1 }], { fingerprint: emptyFingerprint() });
  return { ...s, shift, colaId: cola.id, mealId: meal.id };
}

async function replayBundleSale(s: Awaited<ReturnType<typeof seedBundle>>, opts: { tillPrice?: number } = {}) {
  // The till prices the bundle from its cached menu, as one line.
  const menu = await getPublishedMenu(s.tenantId, s.branchId);
  const shown = menu.categories.flatMap((c) => c.products).find((p) => p.id === s.mealId)!;
  const unitPrice = opts.tillPrice ?? shown.effectivePrice;
  const till = await tillTotals(s.tenantId, s.branchId, [{ productId: s.mealId, unitPrice, quantity: 1, bundled: shown.bundle != null }]);
  const [res] = await ingestEvents(
    { deviceId: s.ctx.deviceId, tenantId: s.tenantId, branchId: s.branchId, createdByUserId: s.ctx.cashierUserId },
    [saleEvent(s.ctx, s.shift.id, {
      clientOrderId: `bundle-offline-${unitPrice}`,
      lines: [{ productId: s.mealId, quantity: 1, selectedOptionIds: [] }],
      lineSnapshots: [{ productId: s.mealId, productNameEn: "Meal", productNameAr: "وجبة", unitPrice, quantity: 1, lineTotal: unitPrice }],
      expectedTotal: till.total,
      payments: [{ clientPaymentId: "p1", method: "cash", amount: till.total, tenderedAmount: till.total }],
    })],
  );
  return { res, till };
}

describe("offline replay of a bundle", () => {
  it("records the components at the till's total, the bundle discount allocated, with no drift", async () => {
    const s = await seedBundle();
    const { res, till } = await replayBundleSale(s);
    expect(res.status).toBe("applied");
    expect(till.total).toBe(125.4); // 110 + 14% VAT
    const [order] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    expect(Number(order.total)).toBe(till.total);
    const o = await getOrder(s.tenantId, order.id);
    // 120 gross, 10 off by gross: 8.33 / 1.67.
    expect(o.items.map((i) => [i.productId, i.discountAmount, i.lineTotal])).toEqual([
      [s.productId, "8.33", "91.67"], [s.colaId, "1.67", "18.33"],
    ]);
    const groups = await withTenant(s.tenantId, (tx) => tx.select().from(orderItemBundles).where(eq(orderItemBundles.orderId, order.id)));
    expect(groups.map((g) => g.bundleProductId)).toEqual([s.mealId, s.mealId]);
    const actions = await auditActions(s.tenantId);
    expect(actions).not.toContain("pos.replay.price_drift");
  });

  it("a bundle repriced while the till was offline: the till's price wins and the drift is audited", async () => {
    const s = await seedBundle();
    const { res } = await replayBundleSale(s, { tillPrice: 105 });
    expect(res.status).toBe("applied");
    const [order] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    expect(order.subtotal).toBe("105.00");
    expect(await auditActions(s.tenantId)).toContain("pos.replay.price_drift");
  });

  /** Sum of the recorded component line totals, in piastres. */
  const linesCents = (items: { lineTotal: string }[]) => items.reduce((sum, i) => sum + Math.round(Number(i.lineTotal) * 100), 0);

  it("parts cut below the till's bundle price while offline: the order books what the drawer holds (110), not the parts (70)", async () => {
    const s = await seedBundle();
    // The till sold the Meal at 110 (parts 100 + 20); offline the merchant
    // cut the parts to 50 + 20.
    await updateProduct(s.tenantId, s.productId, { basePrice: "50" });
    const { res, till } = await replayBundleSale(s, { tillPrice: 110 });
    expect(res.status).toBe("applied");
    expect(till.total).toBe(125.4);
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    expect(row.subtotal).toBe("110.00");
    expect(Number(row.total)).toBe(125.4);
    const o = await getOrder(s.tenantId, row.id);
    expect(linesCents(o.items)).toBe(11_000);
    expect(o.items.every((i) => Number(i.discountAmount) >= 0)).toBe(true);
    // Every component still reads gross − discount = net, so refunds and the ETA agree.
    for (const i of o.items) {
      expect(Math.round(Number(i.unitBasePrice) * i.quantity * 100) - Math.round(Number(i.discountAmount) * 100)).toBe(Math.round(Number(i.lineTotal) * 100));
    }
    const payments = await withTenant(s.tenantId, (tx) => tx.select().from(orderPayments).where(eq(orderPayments.orderId, o.id)));
    const doc = buildReceipt({
      order: o, items: o.items, taxCodes: [taxCode(s.tenantId, s.productId), taxCode(s.tenantId, s.colaId)], payments,
      previousUuid: "c".repeat(64), deviceSerial: "POS-001",
    });
    expect(doc.total).toBe(o.total);
    expect(() => toWireReceipt(doc, wireCtx)).not.toThrow();
    // The drift is audited, with the bundle line's till and live prices.
    const [drift] = (await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)))
      .filter((e) => e.action === "pos.replay.price_drift");
    expect(drift).toBeDefined();
    expect((drift.metadata as { driftedLines?: unknown[] }).driftedLines).toEqual([
      { lineIndex: 0, productId: s.mealId, tillUnitPrice: 110, liveUnitPrice: 70 },
    ]);
  });

  it("a till price below the live parts but above the live bundle price: booked at the till's price, the rest a bundle discount", async () => {
    const s = await seedBundle();
    // Offline the bundle itself was cut to 90; the parts still cost 120.
    await updateProduct(s.tenantId, s.mealId, { basePrice: "90" });
    const { res } = await replayBundleSale(s, { tillPrice: 110 });
    expect(res.status).toBe("applied");
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    expect(row.subtotal).toBe("110.00");
    const o = await getOrder(s.tenantId, row.id);
    expect(linesCents(o.items)).toBe(11_000);
    expect(o.items.map((i) => [i.unitBasePrice, i.discountAmount])).toEqual([["100", "8.33"], ["20", "1.67"]]);
    expect(await auditActions(s.tenantId)).toContain("pos.replay.price_drift");
  });
});

const taxCode = (tenantId: string, productId: string): ProductTaxCode => ({
  id: `tc-${productId}`, tenantId, productId, codeSource: "gs1", itemCode: "10007020", egsApprovalStatus: null,
  taxType: "T1", taxSubType: "V001", unitType: "EA", createdAt: new Date(),
});
const wireCtx: WireContext = {
  rin: "200173707", sellerName: "ABC Corp", branchCode: "ABC",
  branchAddress: { country: "EG", governate: "Giza Governorate", regionCity: "Dokki", street: "17 Nabil Al Wakad", buildingNumber: "17" },
  deviceSerial: "POS-001", activityCode: "5610", receiptNumber: "1",
};

describe("a bundle on the fiscal and refund paths", () => {
  it("the ETA document lists the components with their bundle discount as line discounts, and reconciles", async () => {
    const s = await seedBundle();
    await replayBundleSale(s);
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    const order = await getOrder(s.tenantId, row.id);
    const payments = await withTenant(s.tenantId, (tx) => tx.select().from(orderPayments).where(eq(orderPayments.orderId, order.id)));
    const doc = buildReceipt({
      order, items: order.items, taxCodes: [taxCode(s.tenantId, s.productId), taxCode(s.tenantId, s.colaId)], payments,
      previousUuid: "c".repeat(64), deviceSerial: "POS-001",
    });
    expect(doc.total).toBe(order.total);
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines.every((l) => Number(l.discountAmount) > 0)).toBe(true);
    expect(doc.discountTotal).toBe("0.00");
    expect(() => toWireReceipt(doc, wireCtx)).not.toThrow();
  });

  it("refunding one component returns its allocated net amount and the VAT inside it", async () => {
    const s = await seedBundle();
    await replayBundleSale(s);
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(orders));
    const order = await getOrder(s.tenantId, row.id);
    const cola = order.items.find((i) => i.productId === s.colaId)!;
    // The cola's share: 18.33 net + 14% = 20.90 — not its 20 list price + VAT.
    const res = await issueRefund(
      { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      {
        orderId: order.id, kind: "partial",
        lines: [{ orderItemId: cola.id, quantity: 1, amount: 20.9, restock: false }],
        payments: [{ method: "cash", amount: 20.9 }],
        reasonCode: "customer_changed_mind", clientRefundId: "bundle-r1",
      },
    );
    expect(res.totalAmount).toBe(20.9);
    const [line] = await withTenant(s.tenantId, (tx) => tx.select().from(refundLines).where(eq(refundLines.refundId, res.refundId)));
    expect(line.orderItemId).toBe(cola.id);
    expect(line.vatAmount).toBe("2.57");
    // The rest of the bundle is still refundable: the pizza's share, 104.50.
    const rest = await issueRefund(
      { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      {
        orderId: order.id, kind: "partial",
        lines: [{ orderItemId: order.items.find((i) => i.productId === s.productId)!.id, quantity: 1, amount: 104.5, restock: false }],
        payments: [{ method: "cash", amount: 104.5 }],
        reasonCode: "customer_changed_mind", clientRefundId: "bundle-r2",
      },
    );
    expect(Math.round((res.totalAmount + rest.totalAmount) * 100) / 100).toBe(125.4);
  });
});
