import { describe, it, expect } from "vitest";
import { buildReceipt } from "./build-document";
import { FeeLineConfigMissingError } from "./errors";
import type { FiscalSaleInput, FeeLineConfig } from "./provider";
import type { ProductTaxCode } from "./schema";
import type { Order, OrderItem } from "@/server/ordering/schema";

// #232: a payment-method fee on an ETA e-receipt. One 100.00 item at 14% VAT
// (exclusive) plus a 10.00 cash-on-delivery fee added after VAT: 124.00.
const PRODUCT = "11111111-1111-4111-8111-111111111111";

const order = {
  id: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a", tenantId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
  subtotal: "100.00", vatRateSnapshot: "14.00", vatAmount: "14.00", serviceChargeAmount: null, deliveryFee: "0.00",
  discountAmount: "0.00", paymentMethodFee: "10.00", paymentMethodDiscount: "0.00", total: "124.00",
  paymentMethod: "cash", placedAt: new Date("2026-12-08T10:00:00.000Z"),
} as unknown as Order;

const items = [{
  id: "1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a", orderId: order.id, tenantId: order.tenantId, productId: PRODUCT,
  nameEn: "Grill", nameAr: "مشويات", unitBasePrice: "100.00", quantity: 1, lineTotal: "100.00", discountAmount: "0.00",
  selectedModifiers: [], variantId: null, variantNameEn: null, variantNameAr: null, dimensions: null,
}] as OrderItem[];

const taxCodes = [{ productId: PRODUCT, codeSource: "gs1", itemCode: "10000001", taxType: "T1", taxSubType: "V009", unitType: "EA" }] as unknown as ProductTaxCode[];

const fee: FeeLineConfig = { itemCode: "10009001", codeSource: "gs1", taxType: "T1", taxSubType: "V009", unitType: "EA", description: "Cash on delivery fee", internalCode: "COD" };

const input = (feeLines: FiscalSaleInput["feeLines"]): FiscalSaleInput => ({ order, items, taxCodes, payments: [], previousUuid: "", deviceSerial: null, feeLines });

describe("payment-method fee on an e-receipt (#232)", () => {
  it("ships as its own line outside the VAT base, and the document still sums to the order total", () => {
    const doc = buildReceipt(input({ paymentFee: fee }));
    const feeLine = doc.lines.find((l) => l.internalCode === "COD");
    expect(feeLine).toBeDefined();
    expect(feeLine?.taxes ?? []).toEqual([]);
    expect(doc.total).toBe("124.00");
    expect(doc.taxTotals.reduce((n, t) => n + Number(t.amount), 0)).toBeCloseTo(14, 2);
  });

  it("is refused by name when the store has not classified the fee — never dropped", () => {
    expect(() => buildReceipt(input({}))).toThrow(FeeLineConfigMissingError);
  });
});
