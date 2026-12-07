import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getOrder } from "@/server/ordering/service";
import { buildReceipt } from "@/server/fiscal/build-document";
import { toWireReceipt, type WireContext } from "@/server/fiscal/eta-wire";
import type { ProductTaxCode } from "@/server/fiscal/schema";
import { setPricesIncludeVat } from "@/server/tenancy/settings";
import { orderPayments } from "@/server/pos/tender-schema";
import { refundLines } from "@/server/pos/refund-schema";
import { recordSale } from "@/server/pos/record-sale";
import { issueRefund } from "@/server/pos/refund";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { createPromotion } from "./service";

/**
 * Item 8 of #225: a promoted sale on the fiscal and refund paths. Promotions
 * are stored ON the lines (discount_amount / line_total), so the existing
 * ETA builder and refund VAT split must handle them without any change.
 */
async function promotedSale(opts: { inclusive?: boolean } = {}) {
  const s = await seedPosContext("owner");
  await openShiftForCtx(s.ctx);
  if (opts.inclusive) await setPricesIncludeVat(s.tenantId, true);
  await createPromotion(s.tenantId, { nameEn: "Ten percent", type: "percentage", value: "10", channels: ["pos"] }, { fingerprint: emptyFingerprint() });
  // 2 × 100 = 200, 10% off → 180; EG default VAT 14%.
  const expected = opts.inclusive ? 180 : 205.2;
  const receipt = await recordSale(s.ctx, {
    clientOrderId: "promo-sale-1",
    lines: [{ productId: s.productId, quantity: 2, selectedOptionIds: [] }],
    expectedTotal: expected,
    payments: [{ clientPaymentId: "pay-1", method: "cash", amount: expected, tenderedAmount: expected }],
  });
  return { ...s, receipt };
}

const taxCode = (tenantId: string, productId: string): ProductTaxCode => ({
  id: "tc", tenantId, productId, codeSource: "gs1", itemCode: "10007020", egsApprovalStatus: null,
  taxType: "T1", taxSubType: "V001", unitType: "EA", createdAt: new Date(),
});
const wireCtx: WireContext = {
  rin: "200173707", sellerName: "ABC Corp", branchCode: "ABC",
  branchAddress: { country: "EG", governate: "Giza Governorate", regionCity: "Dokki", street: "17 Nabil Al Wakad", buildingNumber: "17" },
  deviceSerial: "POS-001", activityCode: "5610", receiptNumber: "1",
};

describe("promotions on ETA documents (#225)", () => {
  for (const inclusive of [false, true]) {
    it(`reports the promotion as a line discount and reconciles (${inclusive ? "VAT-inclusive" : "VAT-exclusive"})`, async () => {
      const s = await promotedSale({ inclusive });
      const order = await getOrder(s.tenantId, s.receipt.orderId);
      expect(order.items[0].discountAmount).toBe("20.00");
      expect(order.items[0].lineTotal).toBe("180.00");
      const payments = await withTenant(s.tenantId, (tx) => tx.select().from(orderPayments).where(eq(orderPayments.orderId, order.id)));
      const doc = buildReceipt({
        order, items: order.items, taxCodes: [taxCode(s.tenantId, s.productId)], payments,
        previousUuid: "c".repeat(64), deviceSerial: "POS-001",
      });
      expect(doc.total).toBe(order.total);
      expect(Number(doc.lines[0].discountAmount)).toBeGreaterThan(0);
      // Line-level, never a document-level discount ETA would take after tax.
      expect(doc.discountTotal).toBe("0.00");
      // The wire mapping runs ETA's published equations and throws on a mismatch.
      expect(() => toWireReceipt(doc, wireCtx)).not.toThrow();
    });
  }
});

describe("refunding a promoted sale (#225)", () => {
  it("returns the discounted amount and reverses only the VAT inside it", async () => {
    const s = await promotedSale();
    const order = await getOrder(s.tenantId, s.receipt.orderId);
    const item = order.items[0];
    // One of two units back: 90.00 net + 14% = 102.60 — the discounted price.
    const res = await issueRefund(
      { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      {
        orderId: order.id, kind: "partial",
        lines: [{ orderItemId: item.id, quantity: 1, amount: 102.6, restock: false }],
        payments: [{ method: "cash", amount: 102.6 }],
        reasonCode: "customer_changed_mind", clientRefundId: "r1",
      },
    );
    expect(res.totalAmount).toBe(102.6);
    const [line] = await withTenant(s.tenantId, (tx) => tx.select().from(refundLines).where(eq(refundLines.refundId, res.refundId)));
    expect(line.vatAmount).toBe("12.60");
  });

  it("caps a refund at what was actually paid after the promotion", async () => {
    const s = await promotedSale();
    await expect(issueRefund(
      { tenantId: s.tenantId, branchId: s.branchId, actorUserId: s.ctx.cashierUserId, permissions: [...s.ctx.permissions] },
      { orderId: s.receipt.orderId, kind: "full", lines: [], payments: [{ method: "cash", amount: 228 }], reasonCode: "customer_changed_mind", clientRefundId: "r2" },
    )).rejects.toThrow(/exceeds/);
  });
});
