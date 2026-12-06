import { describe, it, expect } from "vitest";
import {
  buildCreditNoteDocument, buildSimplifiedInvoiceDocument, toZatcaInvoiceData, ksaDateTime,
  ZatcaDeliveryFeeUndecidedError, ZatcaVatDisabledError, ZatcaIrreconcilableError, type ZatcaMappingOptions,
} from "./map-order";
import { FiscalDocumentError } from "../errors";
import type { Order, OrderItem } from "@/server/ordering/schema";
import type { Refund, RefundLine } from "@/server/pos/refund-schema";
import type { ZatcaParty } from "./ubl";

const ORDER_ID = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";

/** Only the columns the mapper reads; numerics as Postgres returns them. */
function order(fields: Partial<Order>): Order {
  return {
    id: ORDER_ID, orderNumber: 1042, placedAt: new Date("2026-12-06T09:30:15.000Z"), paymentMethod: "cash",
    discountAmount: "0", subtotal: "100", vatRateSnapshot: "15", vatAmount: "15", serviceChargeAmount: null,
    deliveryFee: "0", total: "115", ...fields,
  } as Order;
}

function item(id: string, lineTotal: string, quantity = 1, names: Partial<OrderItem> = {}): OrderItem {
  return {
    id, orderId: ORDER_ID, productId: `p-${id}`, nameEn: `Item ${id}`, nameAr: `صنف ${id}`,
    quantity, lineTotal, discountAmount: "0", ...names,
  } as OrderItem;
}

const sale = (o: Order, items: OrderItem[], options?: ZatcaMappingOptions) =>
  buildSimplifiedInvoiceDocument({ order: o, items, taxCodes: [], payments: [], previousUuid: "", deviceSerial: null }, options);

const CONTEXT = {
  profile: "simplified", documentType: "invoice", invoiceNumber: "1042", uuid: "u", icv: 7,
  previousInvoiceHash: "pih", seller: { name: "متجر", vatNumber: "399999999900003" }, paymentMeansCode: "10",
  issuedAt: new Date("2026-12-06T09:30:15.000Z"),
} as const;

const lineFacts = (doc: ReturnType<typeof sale>) =>
  doc.lines.map((l) => ({ name: l.description, net: l.lineTotal, vat: l.taxes[0]?.amount, unit: l.unitPrice, qty: l.quantity }));

describe("buildSimplifiedInvoiceDocument", () => {
  it("maps a VAT-exclusive sale: line net is the stored line total, VAT is the stored VAT", () => {
    const doc = sale(order({}), [item("a", "100")]);
    expect(lineFacts(doc)).toEqual([{ name: "صنف a", net: "100.00", vat: "15.00", unit: "100.00", qty: 1 }]);
    expect(doc.total).toBe("115.00");
    expect(doc.taxTotals).toEqual([{ taxType: "S", taxSubType: null, rate: "15", amount: "15.00" }]);
    expect(doc.currency).toBe("SAR");
  });

  it("accepts the figures as Postgres returns them — a rate of 15.00, amounts to any scale", () => {
    const doc = sale(order({ subtotal: "100.000", vatRateSnapshot: "15.00", vatAmount: "15.0000", total: "115.00" }),
      [item("a", "100.0000")]);
    expect(lineFacts(doc)).toEqual([{ name: "صنف a", net: "100.00", vat: "15.00", unit: "100.00", qty: 1 }]);
    expect(doc.taxTotals[0].rate).toBe("15.00");
  });

  it("spreads an order discount over the lines so their nets add up to the stored subtotal", () => {
    // 100 + 50 = 150, order discount 15 -> subtotal 135, VAT 20.25, total 155.25
    const doc = sale(order({ subtotal: "135", vatAmount: "20.25", total: "155.25", discountAmount: "15" }),
      [item("a", "100"), item("b", "50")]);
    expect(lineFacts(doc).map((l) => [l.net, l.vat])).toEqual([["90.00", "13.50"], ["45.00", "6.75"]]);
  });

  it("maps a VAT-inclusive sale: line net is the gross less its VAT", () => {
    const doc = sale(order({ subtotal: "115", vatAmount: "15", total: "115" }), [item("a", "115")]);
    expect(lineFacts(doc)[0]).toMatchObject({ net: "100.00", vat: "15.00" });
    expect(doc.total).toBe("115.00");
  });

  it("issues the service charge as its own standard-rated line", () => {
    // subtotal 100, service 10 -> taxable 110, VAT 16.50, total 126.50
    const doc = sale(order({ serviceChargeAmount: "10", vatAmount: "16.5", total: "126.5" }), [item("a", "100")]);
    expect(lineFacts(doc).map((l) => [l.net, l.vat])).toEqual([["100.00", "15.00"], ["10.00", "1.50"]]);
    expect(doc.lines[1].description).toContain("Service charge");
  });

  it("gives a net unit price that multiplies back to the line net", () => {
    const doc = sale(order({ subtotal: "100", vatAmount: "13.04", total: "100" }), [item("a", "100", 3)]);
    expect(lineFacts(doc)[0]).toMatchObject({ net: "86.96", unit: "28.986667", qty: 3 });
  });

  it("rounds VAT half-up on decimals: 15% of 1.50 is 0.23", () => {
    const doc = sale(order({ subtotal: "1.50", vatAmount: "0.23", total: "1.73" }), [item("a", "1.50")]);
    expect(lineFacts(doc)[0]).toMatchObject({ net: "1.50", vat: "0.23" });
    expect(toZatcaInvoiceData(doc, CONTEXT).totals).toEqual({
      lineExtension: "1.50", taxExclusive: "1.50", taxInclusive: "1.73", payable: "1.73",
    });
  });

  it("issues the delivery fee as a standard-rated line whose VAT is inside the fee, leaving the customer's total alone", () => {
    // 100 + 15 VAT + 20 delivery = 135 paid. The 20 contains its own VAT: 17.39 net.
    const doc = sale(order({ deliveryFee: "20", total: "135" }), [item("a", "100")]);
    expect(lineFacts(doc).map((l) => [l.name, l.net, l.vat])).toEqual([
      ["صنف a", "100.00", "15.00"], ["رسوم التوصيل | Delivery fee", "17.39", "2.61"],
    ]);
    const data = toZatcaInvoiceData(doc, CONTEXT);
    expect(data.totals).toEqual({ lineExtension: "117.39", taxExclusive: "117.39", taxInclusive: "135.00", payable: "135.00" });
    expect(data.vatTotal).toBe("17.61"); // exactly 15% of 117.39, half-up
  });

  it("refuses an order with a delivery fee while the tenant's delivery VAT treatment is not decided", () => {
    expect(() => sale(order({ deliveryFee: "20", total: "135" }), [item("a", "100")], { deliveryFeeVat: "not_decided" }))
      .toThrow(ZatcaDeliveryFeeUndecidedError);
    // …but an order with no delivery fee is unaffected by the open decision.
    expect(() => sale(order({}), [item("a", "100")], { deliveryFeeVat: "not_decided" })).not.toThrow();
  });

  it("states the halala a VAT-inclusive price cannot split evenly as a rounding amount, never as a wrong tax", () => {
    // 0.50 including 15%: net 0.43, and 15% of 0.43 is 0.06 — one halala short of 0.50.
    const doc = sale(order({ subtotal: "0.50", vatAmount: "0.07", total: "0.50" }), [item("a", "0.50")]);
    const data = toZatcaInvoiceData(doc, CONTEXT);
    expect(data.taxSubtotals).toEqual([{ taxableAmount: "0.43", taxAmount: "0.06", category: "S", percent: "15.00" }]);
    expect(data.totals).toEqual({
      lineExtension: "0.43", taxExclusive: "0.43", taxInclusive: "0.49", payableRounding: "0.01", payable: "0.50",
    });
  });

  it("always states a category VAT that is exactly the rate of its taxable amount (BR-CO-17)", () => {
    for (let cents = 1; cents <= 3000; cents++) {
      const gross = (cents / 100).toFixed(2);
      const data = toZatcaInvoiceData(sale(order({ subtotal: gross, vatAmount: "0.01", total: gross }), [item("a", gross)]), CONTEXT);
      const [subtotal] = data.taxSubtotals;
      const taxableCents = Math.round(Number(subtotal.taxableAmount) * 100);
      expect(Math.round(Number(subtotal.taxAmount) * 100)).toBe(Math.floor((taxableCents * 15 + 50) / 100));
      expect(data.totals.payable).toBe(gross);
      expect(Math.abs(Math.round(Number(data.totals.payableRounding ?? "0") * 100))).toBeLessThanOrEqual(1);
    }
  });

  it("refuses an order sold with VAT switched off", () => {
    expect(() => sale(order({ vatRateSnapshot: "0", vatAmount: "0", total: "100" }), [item("a", "100")]))
      .toThrow(ZatcaVatDisabledError);
  });

  it("refuses an order whose stored figures do not add up", () => {
    expect(() => sale(order({ total: "120" }), [item("a", "100")])).toThrow(ZatcaIrreconcilableError);
  });

  it("refuses stored VAT that is not the stated rate of the taxable amount", () => {
    expect(() => sale(order({ vatAmount: "10", total: "110" }), [item("a", "100")])).toThrow(ZatcaIrreconcilableError);
  });

  it("raises permanent document errors, which the worker never retries", () => {
    expect(new ZatcaVatDisabledError(ORDER_ID)).toBeInstanceOf(FiscalDocumentError);
  });
});

const refund = (fields: Partial<Refund>): Refund => ({
  id: "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d", orderId: ORDER_ID, kind: "full", reasonCode: "damaged", reasonText: null,
  totalAmount: "115", vatAmount: "15", createdAt: new Date("2026-12-06T12:00:00.000Z"), ...fields,
} as Refund);

const refundLine = (orderItemId: string, quantity: number, amount: string): RefundLine =>
  ({ id: `rl-${orderItemId}`, orderItemId, quantity, amount, vatAmount: "0", restock: false } as RefundLine);

const creditNote = (r: Refund, lines: RefundLine[], o: Order, items: OrderItem[]) =>
  buildCreditNoteDocument({ parentUuid: "x", refund: r, lines, items, order: o, taxCodes: [], previousUuid: "", deviceSerial: null });

describe("buildCreditNoteDocument", () => {
  it("mirrors the sale for a full refund of everything paid", () => {
    const doc = creditNote(refund({}), [], order({}), [item("a", "100")]);
    expect(doc.docType).toBe("return_receipt");
    expect(lineFacts(doc)).toEqual([{ name: "صنف a", net: "100.00", vat: "15.00", unit: "100.00", qty: 1 }]);
    expect(doc.total).toBe("115.00");
  });

  it("itemises a partial refund whose line amounts include VAT", () => {
    // 2 x 50 + 1 x 100 sold exclusive: subtotal 200, VAT 30, total 230. One of the 50s comes back: 57.50.
    const o = order({ subtotal: "200", vatAmount: "30", total: "230" });
    const doc = creditNote(refund({ kind: "partial", totalAmount: "57.5", vatAmount: "7.5" }),
      [refundLine("a", 1, "57.5")], o, [item("a", "100", 2), item("b", "100")]);
    expect(lineFacts(doc)).toEqual([{ name: "صنف a", net: "50.00", vat: "7.50", unit: "50.00", qty: 1 }]);
    expect(doc.total).toBe("57.50");
  });

  it("itemises a partial refund whose line amounts exclude VAT", () => {
    const o = order({ subtotal: "200", vatAmount: "30", total: "230" });
    const doc = creditNote(refund({ kind: "partial", totalAmount: "57.5", vatAmount: "7.5" }),
      [refundLine("a", 1, "50")], o, [item("a", "100", 2), item("b", "100")]);
    expect(lineFacts(doc)[0]).toMatchObject({ net: "50.00", vat: "7.50" });
  });

  it("refuses a refund that names no items and is not the whole sale", () => {
    expect(() => creditNote(refund({ totalAmount: "50", vatAmount: "6.52" }), [], order({}), [item("a", "100")]))
      .toThrow(ZatcaIrreconcilableError);
  });

  it("refuses a refund whose lines do not account for the money returned", () => {
    const o = order({ subtotal: "200", vatAmount: "30", total: "230" });
    expect(() => creditNote(refund({ kind: "partial", totalAmount: "80", vatAmount: "10.43" }),
      [refundLine("a", 1, "57.5")], o, [item("a", "100", 2), item("b", "100")])).toThrow(ZatcaIrreconcilableError);
  });
});

const SELLER: ZatcaParty = { name: "متجر", vatNumber: "399999999900003" };

describe("toZatcaInvoiceData", () => {
  const doc = sale(order({ serviceChargeAmount: "10", vatAmount: "16.5", total: "126.5" }), [item("a", "100", 2)]);
  const data = toZatcaInvoiceData(doc, { ...CONTEXT, seller: SELLER });

  it("states the totals ZATCA's identities require", () => {
    expect(data.totals).toEqual({ lineExtension: "110.00", taxExclusive: "110.00", taxInclusive: "126.50", payable: "126.50" });
    expect(data.vatTotal).toBe("16.50");
    expect(data.taxSubtotals).toEqual([{ taxableAmount: "110.00", taxAmount: "16.50", category: "S", percent: "15.00" }]);
  });

  it("gives every line its amount including VAT", () => {
    expect(data.lines.map((l) => [l.id, l.quantity, l.lineNet, l.vatAmount, l.lineWithVat, l.percent])).toEqual([
      ["1", "2", "100.00", "15.00", "115.00", "15.00"],
      ["2", "1", "10.00", "1.50", "11.50", "15.00"],
    ]);
  });

  it("dates the invoice at the moment it is issued, in Saudi local time — not when the order was placed", () => {
    // The order was placed at 09:30:15Z on the 6th; this document is issued 30 hours later.
    const later = toZatcaInvoiceData(doc, { ...CONTEXT, issuedAt: new Date("2026-12-07T15:30:15.000Z") });
    expect([later.issueDate, later.issueTime]).toEqual(["2026-12-07", "18:30:15"]);
    expect(data.issueDate).toBe("2026-12-06");
    expect(data.issueTime).toBe("12:30:15");
    expect(ksaDateTime(new Date("2026-12-06T21:30:00.000Z"))).toEqual({ date: "2026-12-07", time: "00:30:00" });
  });
});
