import { describe, it, expect } from "vitest";
import {
  buildReceipt, buildReturnReceipt, attributeReturnVat, lineTaxCapacity, assertLinesCarryTheirOwnVat,
  type ReturnDraft, type ReturnAmountBasis,
} from "./build-document";
import {
  FiscalDocumentError,
  MissingTaxCodeError,
  FeeLineConfigMissingError,
  IrreconcilableOrderError,
  EmptyReturnReceiptError,
  RefundLineOrphanError,
  UnsupportedTaxTypeError,
  BuyerIdRequiredError,
  MissingTaxSubTypeError,
  MissingReferenceUuidError,
  EtaTotalsMismatchError,
  NonPositiveLineTaxError,
  DisproportionateRefundLineError,
} from "./errors";
import { EtaFiscalProvider } from "./eta-provider";
import { stringifyWire } from "./serialize";
import { toWireReceipt, finalizeReceipt, type WireContext } from "./eta-wire";
import { addDecimal, sumDecimal, compareDecimal, isZeroDecimal, subtractDecimal, allocateLargestRemainder } from "./decimal";
import type {
  FiscalSaleInput, FiscalRefundInput, FiscalDocument, FiscalDocLine, FeeLineConfig,
} from "./provider";
import type { ProductTaxCode } from "./schema";
import type { Order, OrderItem } from "@/server/ordering/schema";
import type { Refund, RefundLine } from "@/server/pos/refund-schema";
import type { OrderPayment } from "@/server/pos/tender-schema";

const PRODUCT_A = "11111111-1111-4111-8111-111111111111";
const PRODUCT_B = "22222222-2222-4222-8222-222222222222";
const PLACED_AT = new Date("2026-07-24T09:30:15.000Z");

/**
 * The fixture sale is arithmetically consistent with `computeOrderTotals`
 * (src/lib/order-totals.ts) at 14% VAT + 10% service charge, so the mapper is
 * exercised against numbers a real `placeOrder` would have persisted:
 *
 *   line A  100.00 x 2 = 200.00, line discount 20.00 -> lineTotal 180.00
 *   line B   50.00 x 1 =  50.00, line discount  0.00 -> lineTotal  50.00
 *   sum(lineTotal) 230.00 - order discount 30.00     -> subtotal   200.00
 *   service charge 10%  20.00 -> taxable 220.00, VAT 14%             30.80
 *   total = 220.00 + 30.80 + delivery 25.00                        = 275.80
 */
const order: Order = {
  id: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a",
  tenantId: "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
  branchId: "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c",
  orderNumber: 1042,
  status: "completed",
  fulfillmentType: "delivery",
  channel: "pos",
  paymentStatus: "paid",
  paymentMethod: "cash",
  paymentReference: null,
  paymentProofUrl: null,
  paymentProofPath: null,
  paymentProviderRef: null,
  customerName: "Walk-in",
  customerPhone: "+201000000000",
  customerEmail: null,
  notes: null,
  locale: null,
  cashierUserId: null,
  rxReviewStatus: "not_required",
  customerId: null,
  discountAmount: "30.00",
  discountReason: "Loyalty",
  deliveryAreaId: null,
  deliveryAreaNameSnapshot: null,
  deliveryAddressText: null,
  shippingZoneId: null,
  shippingZoneNameSnapshot: null,
  shippingAddress: null,
  shippingEtaMinDays: null,
  shippingEtaMaxDays: null,
  subtotal: "200.00",
  vatRateSnapshot: "14",
  vatAmount: "30.80",
  serviceChargeAmount: "20.00",
  deliveryFee: "25.00",
  total: "275.80",
  statusToken: "tok",
  scheduledFor: null,
  cancelReason: null,
  placedAt: PLACED_AT,
  updatedAt: PLACED_AT,
};

const item = (over: Partial<OrderItem> & Pick<OrderItem, "id" | "productId">): OrderItem => ({
  tenantId: order.tenantId,
  orderId: order.id,
  variantId: null,
  variantNameEn: null,
  variantNameAr: null,
  nameEn: "Item",
  nameAr: "صنف",
  unitBasePrice: "100.00",
  quantity: 1,
  lineTotal: "100.00",
  discountAmount: "0.00",
  selectedModifiers: [],
  dimensions: null,
  ...over,
});

const items: OrderItem[] = [
  item({
    id: "1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a",
    productId: PRODUCT_A,
    nameEn: "Shawarma Plate",
    unitBasePrice: "100.00",
    quantity: 2,
    lineTotal: "180.00",
    discountAmount: "20.00",
  }),
  item({
    id: "2a2a2a2a-2a2a-4a2a-8a2a-2a2a2a2a2a2a",
    productId: PRODUCT_B,
    nameEn: "Mint Lemonade",
    unitBasePrice: "50.00",
    quantity: 1,
    lineTotal: "50.00",
  }),
];

const taxCode = (productId: string, over: Partial<ProductTaxCode> = {}): ProductTaxCode => ({
  id: `tc-${productId}`,
  tenantId: order.tenantId,
  productId,
  codeSource: "gs1",
  itemCode: "10007020",
  egsApprovalStatus: null,
  taxType: "T1",
  taxSubType: "V001",
  unitType: "EA",
  createdAt: PLACED_AT,
  ...over,
});

const taxCodes: ProductTaxCode[] = [
  taxCode(PRODUCT_A),
  taxCode(PRODUCT_B, { codeSource: "egs", itemCode: "EG-2001", unitType: "PCE" }),
];

const feeConfig = (over: Partial<FeeLineConfig>): FeeLineConfig => ({
  itemCode: "10008000",
  codeSource: "gs1",
  taxType: "T1",
  taxSubType: "V001",
  unitType: "EA",
  description: "Service charge",
  internalCode: "SVC",
  ...over,
});

const feeLines = {
  serviceCharge: feeConfig({}),
  delivery: feeConfig({ itemCode: "10009000", description: "Delivery", internalCode: "DLV" }),
};

const payment = (over: Partial<OrderPayment> & Pick<OrderPayment, "id" | "method" | "amount">): OrderPayment => ({
  tenantId: order.tenantId,
  orderId: order.id,
  tipAmount: "0",
  tenderedAmount: null,
  changeAmount: null,
  reference: null,
  takenByUserId: "4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a",
  shiftId: null,
  clientPaymentId: `cp-${over.id}`,
  createdAt: PLACED_AT,
  ...over,
});

const payments: OrderPayment[] = [payment({ id: "p1", method: "cash", amount: "275.80" })];

const saleInput: FiscalSaleInput = {
  order,
  items,
  taxCodes,
  payments,
  feeLines,
  previousUuid: "c".repeat(64),
  deviceSerial: "POS-001",
};

const wireCtx: WireContext = {
  rin: "200173707",
  sellerName: "ABC Corp",
  branchCode: "ABC",
  branchAddress: { country: "EG", governate: "Giza Governorate", regionCity: "Dokki", street: "17 Nabil Al Wakad", buildingNumber: "17" },
  deviceSerial: "POS-001",
  activityCode: "5610",
  receiptNumber: "1042",
};

describe("buildReceipt", () => {
  it("builds an e_receipt with a null uuid and the supplied chain head", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.docType).toBe("e_receipt");
    // The uuid is computed later, from the serialized WIRE document (finalizeReceipt).
    expect(doc.uuid).toBeNull();
    expect(doc.previousUuid).toBe("c".repeat(64));
    expect(doc.referenceUuid).toBeNull();
    expect(doc.currency).toBe("EGP");
  });

  it("defaults the buyer to an unidentified natural person", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.buyer).toEqual({ type: "P" });
  });

  it("maps each line's fiscal codes from that product's ProductTaxCode", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.lines[0]).toMatchObject({
      itemCode: "10007020",
      codeSource: "gs1",
      taxType: "T1",
      taxSubType: "V001",
      unitType: "EA",
      description: "Shawarma Plate",
      quantity: 2,
    });
    expect(doc.lines[1]).toMatchObject({ itemCode: "EG-2001", codeSource: "egs", unitType: "PCE" });
  });

  it("sets internalCode from the product id", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.lines[0].internalCode).toBe(PRODUCT_A);
    expect(doc.lines[1].internalCode).toBe(PRODUCT_B);
  });

  it("maps the document total verbatim from orders.total, to the cent (F9)", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.total).toBe(order.total);
    expect(doc.total).toBe("275.80");
    expect(doc.subtotal).toBe("200.00");
  });

  it("derives unitPrice from the line's own totalSale, not the stored column", () => {
    // Main Calculations: "totalSale = quantity * unitPrice". For these lines
    // the derived price coincides with the stored one (2 x 100.00 = 180.00 +
    // 20.00 discount), but it is computed, never copied — see the modifier
    // case below for why the stored column cannot be trusted.
    const doc = buildReceipt(saleInput);
    expect(doc.lines[0].unitPrice).toBe("100.00000");
    expect(doc.lines[1].unitPrice).toBe("50.00000");
  });

  it("throws MissingTaxCodeError naming the product when a line has no tax code", () => {
    const input = { ...saleInput, taxCodes: [taxCode(PRODUCT_A)] };
    expect(() => buildReceipt(input)).toThrow(MissingTaxCodeError);
    try {
      buildReceipt(input);
      expect.unreachable("buildReceipt should have thrown");
    } catch (err) {
      expect((err as MissingTaxCodeError).productId).toBe(PRODUCT_B);
      expect((err as MissingTaxCodeError).message).toContain(PRODUCT_B);
    }
  });

  it("issues at the order's placedAt as second-precision ISO UTC", () => {
    expect(buildReceipt(saleInput).issuedAt).toBe("2026-07-24T09:30:15Z");
  });
});

describe("buildReceipt — modifier-priced lines (unitBasePrice excludes modifiers)", () => {
  // ordering/service.ts stores the BASE price for a plain product line and
  // keeps modifier price deltas only in selectedModifiers, while lineTotal
  // includes them. Here: base 100.00 x 2 = 200.00, but the line was actually
  // priced at 115.00 each (a 15.00 modifier), so lineTotal is 230.00.
  const modified = item({
    id: "m1",
    productId: PRODUCT_A,
    nameEn: "Shawarma Plate + extra meat",
    unitBasePrice: "100.00",
    quantity: 2,
    lineTotal: "230.00",
    discountAmount: "0.00",
    selectedModifiers: [
      { groupNameEn: "Extras", groupNameAr: "إضافات", optionNameEn: "Extra meat", optionNameAr: "لحم إضافي", priceDelta: "15.00" },
    ],
  });
  const modOrder: Order = {
    ...order,
    discountAmount: "0.00",
    subtotal: "230.00",
    serviceChargeAmount: null,
    deliveryFee: "0.00",
    vatAmount: "32.20",
    total: "262.20",
  };
  const input = { ...saleInput, order: modOrder, items: [modified], taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined };

  it("prices the line from lineTotal, so the stored base price is not used", () => {
    // The buggy passthrough would have emitted 100.00 here, making
    // totalSale (230.00) != quantity * unitPrice (200.00).
    expect(buildReceipt(input).lines[0].unitPrice).toBe("115.00000");
  });

  it("satisfies totalSale = quantity * unitPrice on the emitted wire document", () => {
    const wire = toWireReceipt(buildReceipt(input), wireCtx);
    const line = (wire.itemData as Record<string, unknown>[])[0];
    expect((line.totalSale as { literal: string }).literal).toBe("230.00");
    expect((line.unitPrice as { literal: string }).literal).toBe("115.00000");
  });

  it("rejects a document whose unitPrice does not extend to its totalSale", () => {
    // The regression guard itself: hand-build the pre-fix shape and confirm
    // the wire boundary now refuses it.
    const doc = buildReceipt(input);
    const broken = { ...doc, lines: [{ ...doc.lines[0], unitPrice: "100.00" }] };
    expect(() => toWireReceipt(broken, wireCtx)).toThrow(/totalSale = quantity \* unitPrice/);
  });
});

describe("buildReceipt — fees as their own receipt lines", () => {
  it("emits a line per non-zero fee, quantity 1, classified from feeLines", () => {
    const doc = buildReceipt(saleInput);
    expect(doc.lines).toHaveLength(4); // 2 products + service charge + delivery

    const service = doc.lines[2];
    expect(service).toMatchObject({ itemCode: "10008000", internalCode: "SVC", description: "Service charge", quantity: 1, lineTotal: "20.00" });

    const delivery = doc.lines[3];
    expect(delivery).toMatchObject({ itemCode: "10009000", internalCode: "DLV", description: "Delivery", quantity: 1, lineTotal: "25.00" });
  });

  it("keeps feesTotal as the semantic sum of both fee columns", () => {
    expect(buildReceipt(saleInput).feesTotal).toBe("45.00");
  });

  it("emits no fee line when both fee columns are zero", () => {
    const plain = { ...order, serviceChargeAmount: null, deliveryFee: "0.00", vatAmount: "28.00", total: "228.00" };
    const doc = buildReceipt({ ...saleInput, order: plain, feeLines: undefined });
    expect(doc.lines).toHaveLength(2);
    expect(doc.feesTotal).toBe("0.00");
  });

  it("throws FeeLineConfigMissingError naming the unconfigured service charge", () => {
    const input = { ...saleInput, feeLines: { delivery: feeLines.delivery } };
    expect(() => buildReceipt(input)).toThrow(FeeLineConfigMissingError);
    try {
      buildReceipt(input);
      expect.unreachable("buildReceipt should have thrown");
    } catch (err) {
      expect((err as FeeLineConfigMissingError).fee).toBe("serviceCharge");
      expect((err as FeeLineConfigMissingError).amount).toBe("20.00");
    }
  });

  it("throws FeeLineConfigMissingError naming the unconfigured delivery fee", () => {
    const input = { ...saleInput, feeLines: { serviceCharge: feeLines.serviceCharge } };
    try {
      buildReceipt(input);
      expect.unreachable("buildReceipt should have thrown");
    } catch (err) {
      expect((err as FeeLineConfigMissingError).fee).toBe("delivery");
      expect((err as FeeLineConfigMissingError).amount).toBe("25.00");
    }
  });
});

describe("buildReceipt — a shipped order's fee is the delivery fee (S1)", () => {
  // computeShippingFee's result is stored in orders.deliveryFee, so a shipped
  // order needs exactly the delivery fee line configuration — no separate one.
  const shippedOrder: Order = {
    ...order,
    fulfillmentType: "shipping",
    shippingZoneId: "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a",
    shippingZoneNameSnapshot: "Cairo & Giza",
    shippingAddress: { governorate: "Giza", city: "Dokki", street: "12 Tahrir St" },
    shippingEtaMinDays: 2,
    shippingEtaMaxDays: 4,
  };

  it("emits the shipping fee on the delivery fee line, outside the taxable base", () => {
    const doc = buildReceipt({ ...saleInput, order: shippedOrder });
    expect(doc.lines[3]).toMatchObject({ itemCode: "10009000", internalCode: "DLV", quantity: 1, lineTotal: "25.00" });
    expect(doc.lines[3].taxes).toEqual([]);
  });

  it("fails with the delivery FeeLineConfigMissingError when the delivery fee line is not configured", () => {
    try {
      buildReceipt({ ...saleInput, order: shippedOrder, feeLines: { serviceCharge: feeLines.serviceCharge } });
      expect.unreachable("buildReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FeeLineConfigMissingError);
      expect((err as FeeLineConfigMissingError).fee).toBe("delivery");
      expect((err as FeeLineConfigMissingError).amount).toBe("25.00");
    }
  });
});

describe("buildReceipt — per-line VAT allocation", () => {
  const doc = buildReceipt(saleInput);
  const vatOf = (index: number) => doc.lines[index].taxes[0]?.amount ?? "0.00";

  it("splits orders.vatAmount across the taxed lines so the parts sum EXACTLY", () => {
    const summed = sumDecimal("vat", doc.lines.flatMap((line) => line.taxes.map((tax) => tax.amount)));
    expect(summed).toBe(order.vatAmount);
    expect(summed).toBe("30.80");
  });

  it("allocates proportionally to each line's net amount", () => {
    // Bases after the order discount is pushed down: 156.52 / 43.48 / 20.00,
    // summing to the taxable base 220.00; 14% of that is the stored 30.80.
    expect(vatOf(0)).toBe("21.91");
    expect(vatOf(1)).toBe("6.09");
    expect(vatOf(2)).toBe("2.80");
  });

  it("leaves the delivery line untaxed — computeOrderTotals adds it after VAT", () => {
    // ETA validates taxableItems[T1].amount as
    //   (t2 + netSale + TotalTaxableFees[T5-T12] + valueDifference + t3) * rate / 100,
    // i.e. netSale * rate / 100 for ServeOS (we emit no T2/T3/T5-T12 or
    // valueDifference), so a zero T1 entry on a non-zero netSale would be
    // rejected; the line carries none at all.
    expect(doc.lines[3].taxes).toEqual([]);
  });

  it("pushes the order-level discount onto the lines it actually reduced", () => {
    // 30.00 split over lineTotals 180.00 / 50.00 -> 23.48 / 6.52.
    expect(doc.lines[0].discountAmount).toBe("43.48"); // 20.00 line + 23.48 order
    expect(doc.lines[1].discountAmount).toBe("6.52");
    expect(doc.discountTotal).toBe("0.00"); // nothing left at receipt level
  });

  it("keeps the line net amounts summing to orders.subtotal", () => {
    const products = addDecimal("net", doc.lines[0].lineTotal, doc.lines[1].lineTotal);
    expect(products).toBe(order.subtotal);
  });

  it("reports the document taxTotals as the stored vatAmount", () => {
    expect(doc.taxTotals).toEqual([{ taxType: "T1", taxSubType: "V001", rate: "14", amount: "30.80" }]);
  });

  it("allocates odd cents by largest remainder and still sums exactly", () => {
    // Three lines of 10.00 / 20.00 / 0.01: an exact 14% split is impossible,
    // so the leftover cents go to the largest remainders.
    const oddItems = [
      item({ id: "o1", productId: PRODUCT_A, lineTotal: "10.00", unitBasePrice: "10.00" }),
      item({ id: "o2", productId: PRODUCT_A, lineTotal: "20.00", unitBasePrice: "20.00" }),
      item({ id: "o3", productId: PRODUCT_A, lineTotal: "0.01", unitBasePrice: "0.01" }),
    ];
    const oddOrder: Order = {
      ...order,
      discountAmount: "0.00",
      subtotal: "30.01",
      serviceChargeAmount: null,
      deliveryFee: "0.00",
      vatAmount: "4.20",
      total: "34.21",
    };
    const odd = buildReceipt({ ...saleInput, order: oddOrder, items: oddItems, taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined });

    expect(odd.lines.map((line) => line.taxes[0]?.amount ?? "0.00")).toEqual(["1.40", "2.80", "0.00"]);
    expect(sumDecimal("vat", odd.lines.flatMap((line) => line.taxes.map((t) => t.amount)))).toBe("4.20");
  });

  it("allocates nothing when the order carries no VAT", () => {
    const noVat: Order = { ...order, vatAmount: "0.00", total: "245.00" };
    const doc0 = buildReceipt({ ...saleInput, order: noVat });
    expect(doc0.lines.every((line) => line.taxes.length === 0)).toBe(true);
    expect(doc0.taxTotals).toEqual([]);
  });
});

describe("buildReceipt — VAT-inclusive pricing", () => {
  // Same lines, but the stored total omits VAT on top: prices already contain
  // it, so total = subtotal + serviceCharge + delivery.
  const inclusiveOrder: Order = { ...order, vatAmount: "27.02", total: "245.00" };
  const doc = buildReceipt({ ...saleInput, order: inclusiveOrder });

  it("takes the allocated VAT back out of each line's net amount", () => {
    const grossProducts = addDecimal("gross", doc.lines[0].lineTotal, doc.lines[0].taxes[0].amount);
    expect(grossProducts).toBe("156.52"); // the base before VAT was separated
  });

  it("still sums the allocated VAT to the stored figure exactly", () => {
    expect(sumDecimal("vat", doc.lines.flatMap((line) => line.taxes.map((t) => t.amount)))).toBe("27.02");
  });

  it("derives a net unit price at the 5 decimals ETA permits", () => {
    // Main Calculations: "totalSale = quantity * unitPrice", and netSale must
    // be tax-exclusive — so a VAT-inclusive stored price cannot be reused.
    expect(doc.lines[0].unitPrice).not.toBe("100.00");
    expect(doc.lines[0].unitPrice.split(".")[1]).toHaveLength(5);
  });

  it("throws IrreconcilableOrderError when the stored figures match neither convention", () => {
    const broken: Order = { ...order, total: "999.99" };
    expect(() => buildReceipt({ ...saleInput, order: broken })).toThrow(IrreconcilableOrderError);
    try {
      buildReceipt({ ...saleInput, order: broken });
      expect.unreachable("buildReceipt should have thrown");
    } catch (err) {
      expect((err as IrreconcilableOrderError).message).toContain("999.99");
      expect((err as IrreconcilableOrderError).orderId).toBe(order.id);
    }
  });
});

describe("buildReceipt — VAT-inclusive DISCOUNTS are netted", () => {
  // 114.00 VAT-inclusive item, 14.00 (inclusive) item discount, 14% VAT:
  //   gross after discount 100.00 -> VAT 100 * 14/114 = 12.28 -> netSale 87.72
  //   net pre-discount price 114.00 / 1.14 = 100.00 -> net discount 12.28
  const single: Order = {
    ...order, discountAmount: "0.00", discountReason: null, subtotal: "100.00", serviceChargeAmount: null,
    deliveryFee: "0.00", vatAmount: "12.28", total: "100.00",
  };
  const singleItems = [item({ id: "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a", productId: PRODUCT_A, unitBasePrice: "114.00", lineTotal: "100.00", discountAmount: "14.00" })];
  const input = { ...saleInput, order: single, items: singleItems, payments: [payment({ id: "pi", method: "cash", amount: "100.00" })] };

  it("reports a 100.00 net unit price and a 12.28 net discount for a 114.00 item discounted by 14.00", () => {
    const [line] = buildReceipt(input).lines;
    expect(line.lineTotal).toBe("87.72");
    expect(line.discountAmount).toBe("12.28");
    expect(line.unitPrice).toBe("100.00000");
  });

  it("unitPrice x quantity equals the NET pre-discount price, with an order discount spread too", () => {
    // Two lines, qty 2 and 1, item discount on one, plus an order discount —
    // all VAT-inclusive. Figures as computeOrderTotals would store them.
    //   A: 114.00 x 2 = 228.00, item discount 28.00 -> lineTotal 200.00
    //   B:  57.00 x 1 =  57.00                     -> lineTotal  57.00
    //   order discount 17.13 -> subtotal 239.87; VAT 239.87 * 14/114 = 29.46
    const spread: Order = {
      ...order, discountAmount: "17.13", subtotal: "239.87", serviceChargeAmount: null,
      deliveryFee: "0.00", vatAmount: "29.46", total: "239.87",
    };
    const spreadItems = [
      item({ id: "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a", productId: PRODUCT_A, unitBasePrice: "114.00", quantity: 2, lineTotal: "200.00", discountAmount: "28.00" }),
      item({ id: "6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b", productId: PRODUCT_B, unitBasePrice: "57.00", quantity: 1, lineTotal: "57.00" }),
    ];
    const doc = buildReceipt({ ...saleInput, order: spread, items: spreadItems, payments: [payment({ id: "ps", method: "cash", amount: "239.87" })] });

    const grossPreDiscount = ["228.00", "57.00"];
    doc.lines.forEach((line, index) => {
      const extended = Number(line.unitPrice) * line.quantity;
      // The net price of what was sold before any discount, to rounding.
      expect(Math.abs(extended - Number(grossPreDiscount[index]) / 1.14)).toBeLessThanOrEqual(0.011);
      // And the receipt equation the wire re-checks, exactly.
      expect(addDecimal("totalSale", line.lineTotal, line.discountAmount)).toBe((Number(line.unitPrice) * line.quantity).toFixed(2));
    });
    // Every ETA equation still holds on the wire (toWireReceipt throws if not).
    expect(stringifyWire(toWireReceipt(doc, wireCtx))).toContain('"totalAmount":239.87');
  });

  it("leaves an exclusive-priced discount untouched — it is already net", () => {
    // Item discount 20.00 + its 180/230 share of the 30.00 order discount.
    expect(buildReceipt(saleInput).lines[0].discountAmount).toBe("43.48");
  });
});

describe("buildReceipt — payment method", () => {
  it("maps a cash tender to ETA's 'C'", () => {
    expect(buildReceipt(saleInput).paymentMethodCode).toBe("C");
  });

  it("maps a card tender to ETA's 'V' — the table's only card row", () => {
    const card = [payment({ id: "p1", method: "card", amount: "275.80" })];
    expect(buildReceipt({ ...saleInput, payments: card }).paymentMethodCode).toBe("V");
  });

  it("maps anything else to 'O' (Others)", () => {
    const other = [payment({ id: "p1", method: "other", amount: "275.80" })];
    expect(buildReceipt({ ...saleInput, payments: other }).paymentMethodCode).toBe("O");
  });

  it("resolves a split payment to the largest tender — v1.2 carries one code", () => {
    const split = [
      payment({ id: "p1", method: "cash", amount: "75.80" }),
      payment({ id: "p2", method: "card", amount: "200.00" }),
    ];
    expect(buildReceipt({ ...saleInput, payments: split }).paymentMethodCode).toBe("V");
  });

  it("falls back to orders.paymentMethod when there are no POS tenders", () => {
    expect(buildReceipt({ ...saleInput, payments: [] }).paymentMethodCode).toBe("C");
    const wallet = { ...order, paymentMethod: "vodafone_cash" as const };
    expect(buildReceipt({ ...saleInput, order: wallet, payments: [] }).paymentMethodCode).toBe("O");
  });
});

const refund: Refund = {
  id: "3a3a3a3a-3a3a-4a3a-8a3a-3a3a3a3a3a3a",
  tenantId: order.tenantId,
  orderId: order.id,
  branchId: order.branchId,
  kind: "partial",
  reasonCode: "damaged",
  reasonText: null,
  totalAmount: "90.00",
  // Zero on purpose: this fixture is the NO-VAT refund, which must keep
  // emitting no taxableItems and no taxTotals (round 1's omission rule). The
  // VAT reversal itself is exercised by `buildReturnReceipt — VAT reversal`
  // below, against refunds that store one.
  vatAmount: "0.00",
  byUserId: "4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a",
  authorizedByUserId: null,
  shiftId: null,
  clientRefundId: "cr-1",
  createdAt: new Date("2026-07-25T11:00:00.000Z"),
};

/** Only line A is returned, and only one of its two units. */
const refundLines: RefundLine[] = [
  {
    id: "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a",
    tenantId: order.tenantId,
    refundId: refund.id,
    orderItemId: items[0].id,
    quantity: 1,
    amount: "90.00",
    vatAmount: "0.00",
    restock: true,
  },
];

const refundInput: FiscalRefundInput = {
  parentUuid: "d".repeat(64),
  refund,
  lines: refundLines,
  items,
  order,
  taxCodes,
  previousUuid: "e".repeat(64),
  deviceSerial: "POS-001",
};

describe("buildReturnReceipt", () => {
  it("references the original sale receipt's uuid", () => {
    const doc = buildReturnReceipt(refundInput);
    expect(doc.docType).toBe("return_receipt");
    expect(doc.referenceUuid).toBe("d".repeat(64));
    expect(doc.previousUuid).toBe("e".repeat(64));
    expect(doc.uuid).toBeNull();
  });

  it("includes only the refunded lines, at the refunded quantity", () => {
    const doc = buildReturnReceipt(refundInput);
    expect(doc.lines).toHaveLength(1);
    expect(doc.lines[0]).toMatchObject({
      itemCode: "10007020",
      internalCode: PRODUCT_A,
      description: "Shawarma Plate",
      quantity: 1,
      lineTotal: "90.00",
    });
  });

  it("carries POSITIVE amounts — Return Receipt v1.2 signals the return via receiptType 'r'", () => {
    // Return Receipt v1.2 describes totalSales/netAmount/totalAmount identically
    // to the sale receipt and defines no negative-amount convention; the return
    // is distinguished only by documentType.receiptType = "r" + referenceUUID.
    const doc = buildReturnReceipt(refundInput);
    expect(doc.total).toBe("90.00");
    expect(doc.subtotal).toBe("90.00");
    expect(doc.lines[0].lineTotal).toBe("90.00");
  });

  it("maps the refund total verbatim from refunds.totalAmount (F9)", () => {
    expect(buildReturnReceipt(refundInput).total).toBe(refund.totalAmount);
  });

  it("throws MissingTaxCodeError naming the product when a refunded line has no tax code", () => {
    const input = { ...refundInput, taxCodes: [taxCode(PRODUCT_B)] };
    try {
      buildReturnReceipt(input);
      expect.unreachable("buildReturnReceipt should have thrown");
    } catch (err) {
      expect((err as MissingTaxCodeError).productId).toBe(PRODUCT_A);
    }
  });

  it("throws EmptyReturnReceiptError for a header-only full refund", () => {
    // issueRefund inserts refund_lines only when the caller named them, so a
    // refund with no lines is reachable; itemData is Mandatory on the return.
    try {
      buildReturnReceipt({ ...refundInput, lines: [] });
      expect.unreachable("buildReturnReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EmptyReturnReceiptError);
      expect((err as EmptyReturnReceiptError).refundId).toBe(refund.id);
      expect((err as EmptyReturnReceiptError).message).toContain(refund.id);
    }
  });

  it("maps a REAL refund through the wire as a v1.2 return receipt", () => {
    const wire = toWireReceipt(buildReturnReceipt(refundInput), wireCtx);
    expect(wire.documentType).toEqual({ receiptType: "r", typeVersion: "1.2" });
    expect((wire.header as Record<string, unknown>).referenceUUID).toBe("d".repeat(64));

    const json = stringifyWire(wire);
    expect(json).toContain('"totalAmount":90.00');
    expect(json).toContain('"netAmount":90.00');
    // No VAT is reversed — refunds store no tax figures; see the builder's
    // JSDoc and addendum section 6.
    expect(json).not.toContain("taxTotals");
    expect(json).not.toContain("taxableItems");
  });

  it("throws RefundLineOrphanError when a refund line's order item was not supplied", () => {
    const orphan: RefundLine = { ...refundLines[0], orderItemId: "not-an-item" };
    try {
      buildReturnReceipt({ ...refundInput, lines: [orphan] });
      expect.unreachable("buildReturnReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RefundLineOrphanError);
      expect((err as RefundLineOrphanError).orderItemId).toBe("not-an-item");
    }
  });
});

// ---------------------------------------------------------------------------
// VAT reversal on the return receipt (round 2 Task 2). Every figure below is
// arithmetically consistent with what `issueRefund` + `refund-vat.ts` actually
// store, so the mapper is exercised against rows a real refund would produce.
// ---------------------------------------------------------------------------

/**
 * A VAT-INCLUSIVE order: 150.00 of items plus a 15.00 service charge is
 * 165.00 gross, of which 165 * 14/114 = 20.26 is VAT. `vatMode` reads this as
 * "inclusive" (total == subtotal + serviceCharge + delivery).
 */
const inclusiveOrder: Order = {
  ...order,
  discountAmount: "0.00",
  discountReason: null,
  subtotal: "150.00",
  serviceChargeAmount: "15.00",
  deliveryFee: "0.00",
  vatAmount: "20.26",
  total: "165.00",
};

/** The same two products, priced to that order: 100.00 and 50.00 gross. */
const inclusiveItems: OrderItem[] = [
  { ...items[0], quantity: 1, lineTotal: "100.00", unitBasePrice: "100.00", discountAmount: "0.00" },
  { ...items[1], quantity: 1, lineTotal: "50.00" },
];

/**
 * A VAT-EXCLUSIVE order — ServeOS's DEFAULT (`pricesIncludeVat ?? false`):
 * one 100.00 item plus 14.00 of VAT is 114.00. `order_items.lineTotal` is
 * 100.00 here, which is the NET figure both refund surfaces copy into a
 * refund line's amount.
 */
const exclusiveOrder: Order = {
  ...order,
  discountAmount: "0.00",
  discountReason: null,
  subtotal: "100.00",
  serviceChargeAmount: "0.00",
  deliveryFee: "0.00",
  vatAmount: "14.00",
  total: "114.00",
};

const exclusiveItems: OrderItem[] = [
  { ...items[0], quantity: 1, lineTotal: "100.00", unitBasePrice: "100.00", discountAmount: "0.00" },
];

const vatRefund = (over: Partial<Refund>): Refund => ({ ...refund, ...over });

const vatRefundLine = (over: Partial<RefundLine> & Pick<RefundLine, "orderItemId" | "amount" | "vatAmount">): RefundLine => ({
  ...refundLines[0],
  id: `rl-${over.orderItemId}`,
  quantity: 1,
  ...over,
});

const returnInput = (over: Partial<FiscalRefundInput>): FiscalRefundInput => ({
  ...refundInput,
  feeLines,
  ...over,
});

/**
 * `refund-vat.ts` stage [5]'s floored shape, reached for real: 190.00/10.00
 * items refunded in full with INVERTED line amounts (10.00/190.00) after a
 * goodwill refund already took most of the VAT, leaving 0.56/0.00 against a
 * 0.56 header. The 10.00 line's money contains 1.23, so reporting 0.56 on it is
 * 0.67 out — past ETA's 0.5 — and no attribution can fix it, because the
 * refund's own amounts and VAT point in opposite directions.
 */
const invertedOrder: Order = {
  ...order,
  discountAmount: "0.00", discountReason: null,
  subtotal: "200.00", serviceChargeAmount: "0.00", deliveryFee: "0.00",
  vatAmount: "24.56", total: "200.00",
};

const invertedItems: OrderItem[] = [
  { ...items[0], quantity: 1, lineTotal: "190.00", unitBasePrice: "190.00", discountAmount: "0.00" },
  { ...items[1], quantity: 1, lineTotal: "10.00", unitBasePrice: "10.00" },
];

const disproportionateRefund: FiscalRefundInput = {
  ...refundInput,
  feeLines,
  order: invertedOrder,
  items: invertedItems,
  refund: { ...refund, kind: "full", totalAmount: "200.00", vatAmount: "0.56" },
  lines: [
    { ...refundLines[0], id: "rl-inv-a", orderItemId: invertedItems[0].id, quantity: 1, amount: "10.00", vatAmount: "0.56" },
    { ...refundLines[0], id: "rl-inv-b", orderItemId: invertedItems[1].id, quantity: 1, amount: "190.00", vatAmount: "0.00" },
  ],
};

/** Every taxableItems amount the wire actually emits, in line order. */
function wireLineTaxes(wire: Record<string, unknown>): (string | undefined)[] {
  return (wire.itemData as Record<string, unknown>[]).map((line) => {
    const taxes = line.taxableItems as { amount: { literal: string } }[] | undefined;
    return taxes?.[0]?.amount.literal;
  });
}

describe("buildReturnReceipt — VAT reversal", () => {
  it("reports each line's STORED VAT and totals to the refund's own figure, to the cent", () => {
    // An itemised partial of both lines of the inclusive order: the refund
    // domain splits 18.42 (the item bucket of 20.26) as 12.28 / 6.14, and each
    // of those IS the VAT inside that line's money — so both ship verbatim.
    const doc = buildReturnReceipt(returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ kind: "partial", totalAmount: "150.00", vatAmount: "18.42" }),
      lines: [
        vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "12.28" }),
        vatRefundLine({ orderItemId: inclusiveItems[1].id, amount: "50.00", vatAmount: "6.14" }),
      ],
    }));

    expect(doc.lines.map((line) => line.taxes.map((tax) => tax.amount))).toEqual([["12.28"], ["6.14"]]);
    expect(doc.lines.map((line) => line.taxes.map((tax) => tax.rate))).toEqual([["14"], ["14"]]);
    // String-exact against `refunds.vatAmount`, not merely close to it.
    expect(sumDecimal("vat", doc.lines.flatMap((line) => line.taxes.map((tax) => tax.amount)))).toBe("18.42");
    expect(doc.taxTotals).toHaveLength(1);
    expect(doc.taxTotals[0].amount).toBe("18.42");
    // netSale is the money less the tax inside it; the line's TOTAL is back to
    // the money, which is what keeps totalAmount = refunds.totalAmount.
    expect(doc.lines.map((line) => line.lineTotal)).toEqual(["87.72", "43.86"]);
    expect(doc.total).toBe("150.00");
    expect(toWireReceipt(doc, wireCtx)).toBeTruthy();
  });

  it("un-does the itemised-full top-up onto a service-charge line rather than breaking rule 42", () => {
    // What `refund-vat.ts` stage [4] actually stores for a full refund of the
    // whole 165.00 balance: the raw item VAT 12.28 / 6.14 topped up by the
    // service charge's 1.84, spread over the line amounts, to 13.51 / 6.75.
    const doc = buildReturnReceipt(returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ kind: "full", totalAmount: "165.00", vatAmount: "20.26" }),
      lines: [
        vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "13.51" }),
        vatRefundLine({ orderItemId: inclusiveItems[1].id, amount: "50.00", vatAmount: "6.75" }),
      ],
    }));

    // Three lines: the two products, capped back to the VAT their own money
    // contains, plus the 15.00 of service charge no refund_lines row named.
    expect(doc.lines).toHaveLength(3);
    expect(doc.lines[2]).toMatchObject({ description: "Service charge", internalCode: "SVC", quantity: 1 });
    expect(doc.lines.map((line) => line.taxes[0].amount)).toEqual(["12.28", "6.14", "1.84"]);
    // The header is still reversed in full — the top-up moved, it did not shrink.
    expect(sumDecimal("vat", doc.lines.map((line) => line.taxes[0].amount))).toBe("20.26");
    expect(doc.taxTotals[0].amount).toBe("20.26");
    expect(doc.total).toBe("165.00");

    // And the whole thing satisfies every published equation, netAmount
    // included: 165.00 - 20.26 = 144.74.
    const json = stringifyWire(toWireReceipt(doc, wireCtx));
    expect(json).toContain('"totalAmount":165.00');
    expect(json).toContain('"netAmount":144.74');
    expect(json).toContain('"taxTotals":[{"taxType":"T1","amount":20.26}]');
  });

  it("proves the un-de-topped shape is what ETA's rule 42 rejects", () => {
    // The same refund emitted VERBATIM — 13.51 on a 100.00 line — reports
    // netSale 86.49, which rule 42 prices at 12.11. 1.40 of drift, nearly
    // three times ETA's (± 0.5) tolerance.
    const doc = buildReturnReceipt(returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ kind: "partial", totalAmount: "100.00", vatAmount: "12.28" }),
      lines: [vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "12.28" })],
    }));
    // Still a totals-consistent document — 86.49 + 13.51 is the same 100.00 —
    // so it is the PER-LINE equation, and nothing else, that refuses it.
    const verbatim: FiscalDocument = {
      ...doc,
      lines: [{
        ...doc.lines[0],
        lineTotal: "86.49",
        unitPrice: "86.49000",
        taxes: [{ ...doc.lines[0].taxes[0], amount: "13.51" }],
      }],
      taxTotals: [{ ...doc.taxTotals[0], amount: "13.51" }],
    };

    try {
      toWireReceipt(verbatim, wireCtx);
      expect.unreachable("toWireReceipt should have refused the un-de-topped line");
    } catch (err) {
      expect(err).toBeInstanceOf(EtaTotalsMismatchError);
      // Round 2 Task 3 widened the equation's TEXT to rule 42's full form; the
      // FIGURES below are byte-identical to the reduced form's, which is the
      // zero-case in action — a return emits no T2/T3/T5-T12/valueDifference,
      // so every added term is zero. (The same identity is pinned directly, on
      // both builders, in `build-invoice.test.ts`.)
      expect((err as EtaTotalsMismatchError).equation).toContain(
        "taxableItems[T1].amount = (T2 + netSale + TotalTaxableFees[T5-T12] + valueDifference + T3) * rate / 100",
      );
      expect((err as EtaTotalsMismatchError).expected).toBe("13.51");
      expect((err as EtaTotalsMismatchError).actual).toBe("12.11");
    }
  });

  it("refuses to invent a fee classification for the money the lines do not name", () => {
    const input = returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      feeLines: undefined,
      refund: vatRefund({ kind: "full", totalAmount: "165.00", vatAmount: "20.26" }),
      lines: [vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "150.00", vatAmount: "20.26" })],
    });
    try {
      buildReturnReceipt(input);
      expect.unreachable("buildReturnReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FeeLineConfigMissingError);
      expect((err as FeeLineConfigMissingError).fee).toBe("serviceCharge");
      expect((err as FeeLineConfigMissingError).amount).toBe("15.00");
    }
  });

  it("adds the tax ON TOP of a VAT-EXCLUSIVE order's line amounts", () => {
    // ServeOS's default pricing. The POS refund screen builds the line from
    // `order_items.lineTotal` (100.00, net) while the tender is the gross
    // 114.00 — so the line's amount IS its netSale and the 14.00 rides on top.
    const doc = buildReturnReceipt(returnInput({
      order: exclusiveOrder,
      items: exclusiveItems,
      refund: vatRefund({ kind: "full", totalAmount: "114.00", vatAmount: "14.00" }),
      lines: [vatRefundLine({ orderItemId: exclusiveItems[0].id, amount: "100.00", vatAmount: "14.00" })],
    }));

    expect(doc.lines).toHaveLength(1);
    expect(doc.lines[0].lineTotal).toBe("100.00");
    expect(doc.lines[0].taxes[0].amount).toBe("14.00");
    expect(doc.taxTotals[0].amount).toBe("14.00");
    expect(doc.total).toBe("114.00");
    // netSale 100.00 * 14 / 100 = 14.00 — rule 42 to the cent, and
    // totalAmount = 100.00 + 14.00.
    const json = stringifyWire(toWireReceipt(doc, wireCtx));
    expect(json).toContain('"netAmount":100.00');
    expect(json).toContain('"totalAmount":114.00');
  });

  it("reports only the VAT the refunded money contains when the stored figure exceeds it", () => {
    // The same exclusive order, refunded PARTIALLY at the item's net 100.00
    // (the POS requires the tender to equal the line amounts), so the refund
    // domain attributes the item's whole 14.00 to money that contains 12.28.
    // Reporting 14.00 would claim credit for tax the customer never got back
    // — and ETA would reject it. See THE DOCUMENT'S VAT CEILING.
    const doc = buildReturnReceipt(returnInput({
      order: exclusiveOrder,
      items: exclusiveItems,
      refund: vatRefund({ kind: "partial", totalAmount: "100.00", vatAmount: "14.00" }),
      lines: [vatRefundLine({ orderItemId: exclusiveItems[0].id, amount: "100.00", vatAmount: "14.00" })],
    }));

    expect(doc.lines[0].taxes[0].amount).toBe("12.28");
    expect(doc.lines[0].lineTotal).toBe("87.72");
    expect(doc.taxTotals[0].amount).toBe("12.28");
    expect(doc.total).toBe("100.00");
    expect(toWireReceipt(doc, wireCtx)).toBeTruthy();
  });

  it("emits no taxableItems and no taxTotals for a zero-VAT refund", () => {
    const wire = toWireReceipt(buildReturnReceipt(refundInput), wireCtx);
    expect(wireLineTaxes(wire)).toEqual([undefined]);
    expect(wire.taxTotals).toBeUndefined();
  });

  it("emits no taxableItems for the LEGACY '0' written before the column existed", () => {
    // Scale-0 zero, not "0.00" — the column default for every refund issued
    // before round 2, and `isZeroDecimal` has to read it as zero.
    const doc = buildReturnReceipt(returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ totalAmount: "100.00", vatAmount: "0" }),
      lines: [vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "0" })],
    }));
    expect(doc.lines[0].taxes).toEqual([]);
    expect(doc.taxTotals).toEqual([]);
    expect(wireLineTaxes(toWireReceipt(doc, wireCtx))).toEqual([undefined]);
  });

  it("refuses a stored line VAT below zero", () => {
    const input = returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ totalAmount: "100.00", vatAmount: "12.28" }),
      lines: [vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "-0.01" })],
    });
    expect(() => buildReturnReceipt(input)).toThrow(IrreconcilableOrderError);
    expect(() => buildReturnReceipt(input)).toThrow("-0.01");
  });

  it("names the CAUSE when a refund's line amounts are disproportionate to its stored VAT", () => {
    try {
      buildReturnReceipt(disproportionateRefund);
      expect.unreachable("buildReturnReceipt should have refused the disproportionate refund");
    } catch (err) {
      expect(err).toBeInstanceOf(DisproportionateRefundLineError);
      const failure = err as DisproportionateRefundLineError;
      expect(failure.code).toBe("disproportionate-refund-line");
      // The figures the owner needs, and a remedy they can actually carry out.
      expect(failure.lineAmount).toBe("10.00");
      expect(failure.lineVat).toBe("0.56");
      expect(failure.capacity).toBe("1.32");
      expect(failure.message).toContain("headerless full refund");
    }
  });

  it("shrinks to the header rather than reporting past it when the lines store more", () => {
    // Unreachable from `issueRefund` (Σ lines IS the header), so this is the
    // corrupted-row guard: the document may never reverse more than the refund
    // itself recorded. 18.42 stored against an 18.00 header shrinks 2:1 across
    // the same amounts, staying inside rule 42 — a shrink big enough to leave a
    // line disproportionate is refused by name instead (test above).
    const doc = buildReturnReceipt(returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ kind: "partial", totalAmount: "150.00", vatAmount: "18.00" }),
      lines: [
        vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "12.28" }),
        vatRefundLine({ orderItemId: inclusiveItems[1].id, amount: "50.00", vatAmount: "6.14" }),
      ],
    }));
    expect(doc.lines.map((line) => line.taxes[0].amount)).toEqual(["12.00", "6.00"]);
    expect(doc.taxTotals[0].amount).toBe("18.00");
    expect(toWireReceipt(doc, wireCtx)).toBeTruthy();
  });

  it("refuses lines that account for more money than the refund recorded", () => {
    const input = returnInput({
      order: inclusiveOrder,
      items: inclusiveItems,
      refund: vatRefund({ totalAmount: "100.00", vatAmount: "12.28" }),
      lines: [
        vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "12.28" }),
        vatRefundLine({ orderItemId: inclusiveItems[1].id, amount: "50.00", vatAmount: "0.00" }),
      ],
    });
    expect(() => buildReturnReceipt(input)).toThrow(IrreconcilableOrderError);
    expect(() => buildReturnReceipt(input)).toThrow("150.00");
  });
});

describe("toWireReceipt — per-line tax equation", () => {
  const doc = buildReturnReceipt(returnInput({
    order: inclusiveOrder,
    items: inclusiveItems,
    refund: vatRefund({ kind: "partial", totalAmount: "100.00", vatAmount: "12.28" }),
    lines: [vatRefundLine({ orderItemId: inclusiveItems[0].id, amount: "100.00", vatAmount: "12.28" })],
  }));

  /** The same document with a different line tax, and `total` moved with it so
   *  the DOCUMENT equations still hold — leaving the per-line one as the only
   *  thing under test. */
  const tampered = (amount: string): FiscalDocument => ({
    ...doc,
    lines: [{ ...doc.lines[0], taxes: [{ ...doc.lines[0].taxes[0], amount }] }],
    taxTotals: [{ ...doc.taxTotals[0], amount }],
    total: addDecimal("total", doc.lines[0].lineTotal, amount),
  });

  it("rejects a NEGATIVE line tax — a return may not invent an input tax credit", () => {
    try {
      toWireReceipt(tampered("-1.00"), wireCtx);
      expect.unreachable("toWireReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(NonPositiveLineTaxError);
      expect((err as NonPositiveLineTaxError).amount).toBe("-1.00");
      expect((err as NonPositiveLineTaxError).taxType).toBe("T1");
    }
  });

  it("rejects a ZERO line tax — round 1's rule is to OMIT the entry, not emit it", () => {
    expect(() => toWireReceipt(tampered("0.00"), wireCtx)).toThrow(NonPositiveLineTaxError);
  });

  it("accepts drift inside ETA's own (± 0.5) tolerance rather than a stricter bound of ours", () => {
    // 12.28 is exact; 12.70 is 0.42 out and still inside the published
    // allowance, so it must pass even though it is not what we would emit.
    expect(() => toWireReceipt(tampered("12.70"), wireCtx)).not.toThrow();
    expect(() => toWireReceipt(tampered("12.90"), wireCtx)).toThrow(EtaTotalsMismatchError);
  });
});

/** Proves the two halves compose: a real order row through the builder, the
 *  v1.2 wire mapping, ETA's totals equation, the hash and the QR url. */
describe("buildReceipt -> finalizeReceipt", () => {
  it("satisfies ETA's totalAmount equation on the full discount + fees + VAT fixture", () => {
    // toWireReceipt throws EtaTotalsMismatchError unless
    // totalAmount = Sum(itemData.total) - Sum(extraReceiptDiscountData.amount).
    const doc = buildReceipt(saleInput);
    const wire = toWireReceipt(doc, wireCtx);
    const json = stringifyWire(wire);

    expect(json).toContain('"totalAmount":275.80');
    // The remaining published aggregates, all Sum() over the emitted lines:
    //   netAmount = Sum(netSale)                  156.52 + 43.48 + 20 + 25
    //   totalSales = Sum(totalSale)               200.00 + 50 + 20 + 25
    //   totalCommercialDiscount = Sum(discounts)   43.48 + 6.52
    expect(json).toContain('"netAmount":245.00');
    expect(json).toContain('"totalSales":295.00');
    expect(json).toContain('"totalCommercialDiscount":50.00');
    expect(json).toContain('"feesAmount":0.00');
    expect(json).toContain('"adjustment":0.00');
    expect(json).toContain('"paymentMethod":"C"');
    // 178.43 + 49.57 + 22.80 + 25.00 = 275.80, to the cent.
    expect(json).toContain('"total":178.43');
    expect(json).toContain('"total":25.00');
  });

  it("carries internalCode and the caller's receiptNumber onto the wire", () => {
    const wire = toWireReceipt(buildReceipt(saleInput), { ...wireCtx, receiptNumber: "SO-77" });
    expect((wire.header as Record<string, unknown>).receiptNumber).toBe("SO-77");
    expect((wire.itemData as Record<string, unknown>[])[0].internalCode).toBe(PRODUCT_A);
  });

  it("produces a hashable document whose totalAmount keeps its stored cents", () => {
    const doc = buildReceipt(saleInput);
    const out = finalizeReceipt(doc, wireCtx, { portalBase: "https://invoicing.eta.gov.eg" });

    expect(out.uuid).toMatch(/^[0-9a-f]{64}$/);
    // F9: the stored "275.80" reaches the wire as 275.80 — not 275.8.
    expect(stringifyWire(out.wire)).toContain('"totalAmount":275.80');
    expect(out.qrUrl).toBe(
      `https://invoicing.eta.gov.eg/receipts/search/${out.uuid}/share/2026-07-24T09:30:15Z#Total:275.80,IssuerRIN:200173707`,
    );
  });

  it("reconciles a VAT-inclusive sale too", () => {
    const inclusive: Order = { ...order, vatAmount: "27.02", total: "245.00" };
    const doc = buildReceipt({ ...saleInput, order: inclusive });
    expect(stringifyWire(toWireReceipt(doc, wireCtx))).toContain('"totalAmount":245.00');
  });
});

describe("wire-boundary fail-closed guards", () => {
  it("rejects a T4-classified line — ETA SUBTRACTS T4 in the line-total equation", () => {
    const t4 = { ...saleInput, taxCodes: [taxCode(PRODUCT_A, { taxType: "T4" }), taxCode(PRODUCT_B)] };
    expect(() => toWireReceipt(buildReceipt(t4), wireCtx)).toThrow(UnsupportedTaxTypeError);
  });

  it("accepts the additive tax types either side of T4", () => {
    for (const taxType of ["T3", "T5"]) {
      // Every line has to agree, fee lines included, or the document's own
      // taxTotals would no longer match the sum of its line taxes.
      const codes = [taxCode(PRODUCT_A, { taxType }), taxCode(PRODUCT_B, { taxType })];
      const fees = {
        serviceCharge: feeConfig({ taxType }),
        delivery: feeConfig({ taxType, itemCode: "10009000", description: "Delivery", internalCode: "DLV" }),
      };
      expect(() => toWireReceipt(buildReceipt({ ...saleInput, taxCodes: codes, feeLines: fees }), wireCtx)).not.toThrow();
    }
  });

  it("requires a buyer id at or above ETA's 150,000 threshold for a P-type buyer", () => {
    const big = { ...order, subtotal: "150000.00", serviceChargeAmount: null, deliveryFee: "0.00", discountAmount: "0.00", vatAmount: "0.00", total: "150000.00" };
    const bigItems = [item({ id: "b1", productId: PRODUCT_A, lineTotal: "150000.00", unitBasePrice: "150000.00" })];
    const doc = buildReceipt({ ...saleInput, order: big, items: bigItems, taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined });
    expect(() => toWireReceipt(doc, wireCtx)).toThrow(BuyerIdRequiredError);
  });

  it("allows the same receipt one piastre below the threshold", () => {
    const under = { ...order, subtotal: "149999.99", serviceChargeAmount: null, deliveryFee: "0.00", discountAmount: "0.00", vatAmount: "0.00", total: "149999.99" };
    const underItems = [item({ id: "u1", productId: PRODUCT_A, lineTotal: "149999.99", unitBasePrice: "149999.99" })];
    const doc = buildReceipt({ ...saleInput, order: under, items: underItems, taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined });
    expect(() => toWireReceipt(doc, wireCtx)).not.toThrow();
  });

  it("allows an identified buyer above the threshold", () => {
    const big = { ...order, subtotal: "150000.00", serviceChargeAmount: null, deliveryFee: "0.00", discountAmount: "0.00", vatAmount: "0.00", total: "150000.00" };
    const bigItems = [item({ id: "b1", productId: PRODUCT_A, lineTotal: "150000.00", unitBasePrice: "150000.00" })];
    const doc = buildReceipt({ ...saleInput, order: big, items: bigItems, taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined });
    const identified = { ...doc, buyer: { type: "P" as const, id: "29801011234567", name: "A Customer" } };
    expect(() => toWireReceipt(identified, wireCtx)).not.toThrow();
  });

  it("rejects a business buyer carrying an id but no name", () => {
    // Receipt v1.2 marks BOTH id and name Mandatory for type B; an id alone
    // used to satisfy the guard and would have been rejected by ETA instead.
    const doc = buildReceipt(saleInput);
    const idOnly = { ...doc, buyer: { type: "B" as const, id: "113317713" } };
    try {
      toWireReceipt(idOnly, wireCtx);
      expect.unreachable("toWireReceipt should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(BuyerIdRequiredError);
      expect((err as BuyerIdRequiredError).missing).toEqual(["name"]);
      expect((err as BuyerIdRequiredError).message).toContain("buyer.name");
    }
  });

  it("rejects a business buyer carrying a name but no id", () => {
    const doc = buildReceipt(saleInput);
    const nameOnly = { ...doc, buyer: { type: "B" as const, name: "Taxpayer1" } };
    expect(() => toWireReceipt(nameOnly, wireCtx)).toThrow(/buyer\.id/);
  });

  it("emits for a business buyer carrying both id and name", () => {
    const doc = buildReceipt(saleInput);
    const identified = { ...doc, buyer: { type: "B" as const, id: "113317713", name: "Taxpayer1" } };
    expect(() => toWireReceipt(identified, wireCtx)).not.toThrow();

    const wire = toWireReceipt(identified, wireCtx) as { buyer: Record<string, unknown> };
    expect(wire.buyer).toEqual({ type: "B", id: "113317713", name: "Taxpayer1" });
  });

  it("rejects a P-type buyer at the threshold carrying an id but no name", () => {
    const big = { ...order, subtotal: "150000.00", serviceChargeAmount: null, deliveryFee: "0.00", discountAmount: "0.00", vatAmount: "0.00", total: "150000.00" };
    const bigItems = [item({ id: "b1", productId: PRODUCT_A, lineTotal: "150000.00", unitBasePrice: "150000.00" })];
    const doc = buildReceipt({ ...saleInput, order: big, items: bigItems, taxCodes: [taxCode(PRODUCT_A)], feeLines: undefined });
    const idOnly = { ...doc, buyer: { type: "P" as const, id: "29801011234567" } };
    try {
      toWireReceipt(idOnly, wireCtx);
      expect.unreachable("toWireReceipt should have thrown");
    } catch (err) {
      expect((err as BuyerIdRequiredError).missing).toEqual(["name"]);
    }
  });

  it("honours a caller-supplied threshold", () => {
    const doc = buildReceipt(saleInput); // total 275.80
    expect(() => toWireReceipt(doc, { ...wireCtx, buyerIdThreshold: "100.00" })).toThrow(BuyerIdRequiredError);
  });
});

describe("EtaFiscalProvider", () => {
  it("delegates buildReceipt to the pure builder", () => {
    const doc: FiscalDocument = new EtaFiscalProvider().buildReceipt(saleInput);
    expect(doc).toEqual(buildReceipt(saleInput));
  });

  it("delegates buildReturnReceipt to the pure builder", () => {
    const doc: FiscalDocument = new EtaFiscalProvider().buildReturnReceipt(refundInput);
    expect(doc).toEqual(buildReturnReceipt(refundInput));
  });

  // submit/poll are HTTP, not building — their request/response mapping lives
  // in eta-provider.test.ts against a mocked fetch, and the provider's HTTP
  // seam is asserted in provider.test.ts. This file stays pure.
});

/* ──────────────────────────────────────────────────────────────────────────
 * The return-attribution hammer.
 *
 * `attributeReturnVat` is where the two coordinator invariants actually live —
 * Σ emitted == the stored header, and no line above what ETA's rule 42 lets it
 * carry — and its inputs come from rows `issueRefund` does not fully validate
 * (a full refund's line amounts are never checked against its tenders or its
 * items). The pinned cases above cover the shapes we can name; this covers the
 * ones we cannot, on the same seeded-LCG-and-counters pattern
 * `@/server/pos/refund-vat.test.ts` established, in this file rather than a new
 * one because the function under test is this module's.
 * ────────────────────────────────────────────────────────────────────────── */

/** A tiny deterministic LCG (Numerical Recipes constants) — no dependency, and
 *  the same sequence on every machine and every run. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const ATTRIBUTION_SEED = 20260901;
const ATTRIBUTION_CASES = 10_000;

const pick = <T,>(rnd: () => number, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
const int = (rnd: () => number, maxInclusive: number): number => Math.floor(rnd() * (maxInclusive + 1));

/** Integer cents → the `money(n)` spelling, by string surgery so no fixture
 *  ever rounds a float. */
const cents = (n: number): string => `${Math.floor(Math.abs(n) / 100)}.${String(Math.abs(n) % 100).padStart(2, "0")}`;

const MONEY_2DP = /^\d+\.\d{2}$/; // no leading "-": an emitted tax is never negative

type AttributionCase = {
  drafts: ReturnDraft[];
  headerVat: string;
  rate: string;
  basis: ReturnAmountBasis;
};

/**
 * An ADMISSIBLE case: `buildReturnReceipt` only reaches this function with a
 * non-zero header (the zero path short-circuits), so `headerVat` is always
 * positive. Everything else is deliberately pathological — zero-money lines
 * (zero capacity), stored VAT far above or far below what the money holds, and
 * headers that no distribution of these amounts can satisfy.
 */
function generateAttributionCase(rnd: () => number): AttributionCase {
  const basis: ReturnAmountBasis = rnd() < 0.5 ? "gross" : "net";
  const rate = pick(rnd, ["14", "14.00", "5", "0.50", "10.000"]);
  const n = 1 + int(rnd, 5);

  const drafts: ReturnDraft[] = Array.from({ length: n }, (_, i) => {
    // Exact zeros, single cents, ties (a repeated constant) and ordinary money.
    const amount = pick(rnd, [0, 1, 2, 10_00, 10_00, 100_00, 190_00, 1_000_00]);
    const capacity = Math.round((amount * Number(rate)) / (basis === "net" ? 100 : 100 + Number(rate)));
    return {
      line: {
        itemCode: "1", internalCode: `i${i}`, codeSource: "gs1" as const, taxType: "T1",
        taxSubType: "V001", unitType: "EA", description: `Line ${i}`, quantity: 1, discountAmount: "0.00",
      },
      amount: cents(amount),
      // Around the capacity on purpose: at it, over it (the top-up shape),
      // under it (the floored shape), and exactly zero.
      storedVat: cents(pick(rnd, [0, capacity, capacity, Math.max(0, capacity - 1 - int(rnd, 500)), capacity + 1 + int(rnd, 500)])),
    };
  });

  const storedTotal = drafts.reduce((s, d) => s + Math.round(Number(d.storedVat) * 100), 0);
  // Usually the stored sum (what issueRefund actually writes), sometimes above
  // it (the un-placeable residual) and sometimes below (the corrupted-row
  // shrink). Never zero: that path never reaches this function.
  const headerCents = Math.max(1, pick(rnd, [
    storedTotal, storedTotal, storedTotal + 1 + int(rnd, 2_000), Math.max(0, storedTotal - 1 - int(rnd, 2_000)),
  ]));

  return { drafts, headerVat: cents(headerCents), rate, basis };
}

describe(`return VAT attribution hammer (LCG seed ${ATTRIBUTION_SEED}, deterministic)`, () => {
  it(`holds every invariant over ${ATTRIBUTION_CASES.toLocaleString()} pathological attributions`, () => {
    const rnd = lcg(ATTRIBUTION_SEED);
    const seen = { capSaturated: 0, negativeResidual: 0, allCapped: 0, zeroCapacity: 0, unreported: 0, refused: 0 };

    for (let n = 0; n < ATTRIBUTION_CASES; n++) {
      const input = generateAttributionCase(rnd);
      const { vats, unreported } = attributeReturnVat(input.drafts, input.headerVat, input.rate, input.basis);
      const where = `case ${n}: ${JSON.stringify(input)} → ${JSON.stringify({ vats, unreported })}`;
      const caps = input.drafts.map((d) => lineTaxCapacity(d.amount, input.rate, input.basis));

      // 1. One figure per draft, in the order they were given.
      expect(vats.length, where).toBe(input.drafts.length);

      // 2. Every figure is a plain, non-negative 2dp numeral — no line may
      //    report an invented input tax credit.
      for (const vat of vats) expect(vat, where).toMatch(MONEY_2DP);
      expect(unreported, where).toMatch(MONEY_2DP);

      // 3. NO LINE ABOVE ITS RULE-42 CAPACITY. This is the invariant the whole
      //    de-top exists to hold, and the one a leftover cent could break.
      for (const [i, vat] of vats.entries()) {
        expect(compareDecimal(vat, caps[i]), `${where} (line ${i} cap ${caps[i]})`).toBeLessThanOrEqual(0);
      }

      // 4. CONVERGENCE ON THE STORED HEADER: what is reported plus what could
      //    not be placed is the refund's own figure, to the cent — except on
      //    the corrupted-row shrink, where reporting BELOW it is the point.
      const reported = sumDecimal("reported", vats);
      const accounted = addDecimal("accounted", reported, unreported);
      // The shrink is chosen on the CAPPED sum, not the stored one: a line
      // storing more than its money holds is capped first, so a refund can
      // store above its header and still leave a positive residual.
      const cappedSum = sumDecimal("capped", input.drafts.map((d, i) =>
        compareDecimal(d.storedVat, caps[i]) > 0 ? caps[i] : d.storedVat));
      if (compareDecimal(cappedSum, input.headerVat) > 0) {
        seen.negativeResidual++;
        expect(reported, where).toBe(input.headerVat);
        expect(unreported, where).toBe("0.00");
      } else {
        expect(accounted, where).toBe(input.headerVat);
      }

      // 5. Deterministic — the same refund must always hash to the same document.
      if (n % 10 === 0) {
        expect(attributeReturnVat(input.drafts, input.headerVat, input.rate, input.basis), where)
          .toEqual({ vats, unreported });
      }

      // 6. And whatever comes out either survives the proportionality check or
      //    is refused BY NAME — never with a bare Error.
      const lines: FiscalDocLine[] = input.drafts.map((draft, i) => ({
        ...draft.line,
        unitPrice: "0.00000",
        taxes: isZeroDecimal(vats[i])
          ? []
          : [{ taxType: draft.line.taxType, taxSubType: draft.line.taxSubType, rate: input.rate, amount: vats[i] }],
        lineTotal: input.basis === "net" ? draft.amount : subtractDecimal("netSale", draft.amount, vats[i]),
      }));
      try {
        assertLinesCarryTheirOwnVat(lines, input.drafts, "r1", input.rate);
      } catch (err) {
        expect(err, where).toBeInstanceOf(DisproportionateRefundLineError);
        seen.refused++;
      }

      if (vats.some((vat, i) => !isZeroDecimal(caps[i]) && compareDecimal(vat, caps[i]) === 0)) seen.capSaturated++;
      if (vats.every((vat, i) => compareDecimal(vat, caps[i]) === 0)) seen.allCapped++;
      if (caps.some((cap) => isZeroDecimal(cap))) seen.zeroCapacity++;
      if (!isZeroDecimal(unreported)) seen.unreported++;
    }

    // The hammer is only worth committing if it actually reaches the corners.
    expect(seen.capSaturated).toBeGreaterThan(100);
    expect(seen.negativeResidual).toBeGreaterThan(100);
    expect(seen.allCapped).toBeGreaterThan(100);
    expect(seen.zeroCapacity).toBeGreaterThan(100);
    expect(seen.unreported).toBeGreaterThan(100);
    expect(seen.refused).toBeGreaterThan(100);
  });
});

describe("allocateLargestRemainder — the zero-weight sign rule", () => {
  // This is WHY the four `shareOverPositive` call sites are hardening rather
  // than repairs, and it is pinned rather than argued because the whole
  // question is whether removing that guard would be safe.
  const hasZeroWeightShare = (total: string, weights: string[]): boolean =>
    allocateLargestRemainder("probe", total, weights)
      .some((part, i) => isZeroDecimal(weights[i]) && !isZeroDecimal(part));

  it("never hands a leftover cent to a zero weight when the total is POSITIVE", () => {
    // A zero weight's remainder is exactly zero; with k cents left over, Σ
    // remainders is k * Σweights and each is below Σweights, so at least k + 1
    // entries hold a positive remainder and take them first.
    const rnd = lcg(20260903);
    let checked = 0;
    for (let n = 0; n < 20_000; n++) {
      const count = 2 + int(rnd, 4);
      const weights = Array.from({ length: count }, () => cents(rnd() < 0.4 ? 0 : int(rnd, 20_000)));
      if (!weights.some((w) => isZeroDecimal(w)) || weights.every((w) => isZeroDecimal(w))) continue;
      const sum = sumDecimal("sum", weights);
      const total = cents(int(rnd, Math.round(Number(sum) * 100)));
      checked++;
      expect(hasZeroWeightShare(total, weights), `weights ${weights} total ${total}`).toBe(false);
    }
    expect(checked).toBeGreaterThan(5_000);
  });

  it("DOES hand one to a zero weight when the total is negative — the case that made this a rule", () => {
    // Every remainder is then ≤ 0, so a remainder of zero is the LARGEST and a
    // zero weight sorts FIRST. `@/server/pos/refund-vat`'s `floorLineVatsAt0`
    // already excludes zero weights for exactly this reason; nothing in THIS
    // module passes a negative total, which is what makes the four guards
    // structural rather than corrective.
    expect(allocateLargestRemainder("probe", "-0.07", ["0.00", "0.01", "0.01", "0.01"])[0]).toBe("-0.01");
  });
});

const SALE_SEED = 20260902;
const SALE_CASES = 10_000;

/**
 * An ADMISSIBLE sale: the figures are shaped the way `computeOrderTotals` would
 * leave them (VAT derived from `subtotal + serviceCharge`, delivery outside the
 * base, `total` on one of the two conventions `vatMode` recognises), while the
 * LINES are deliberately degenerate — zero-`lineTotal` items, single cents,
 * repeated constants that tie the remainders, and order discounts big enough to
 * take a line to nothing. Those are the shapes that used to hand a leftover cent
 * to a zero weight.
 */
function generateSaleCase(rnd: () => number): FiscalSaleInput {
  const rate = pick(rnd, ["14.00", "14", "5", "10.000"]);
  const rateNumber = Number(rate);
  const inclusive = rnd() < 0.5;
  const n = 1 + int(rnd, 4);

  const lineCents = Array.from({ length: n }, () => pick(rnd, [0, 0, 1, 2, 33_33, 100_00, 100_00, 190_00]));
  const gross = lineCents.reduce((s, c) => s + c, 0);
  const discount = gross > 0 && rnd() < 0.55 ? int(rnd, gross) : 0;
  const subtotal = gross - discount;
  const serviceCharge = rnd() < 0.4 ? Math.round(subtotal * pick(rnd, [0.05, 0.1, 0.125])) : 0;
  const taxable = subtotal + serviceCharge;
  const delivery = pick(rnd, [0, 0, 1, 25_00]);
  const vat = rnd() < 0.15
    ? 0 // vatEnabled off — the omission path
    : Math.round(inclusive ? (taxable * rateNumber) / (100 + rateNumber) : (taxable * rateNumber) / 100);
  const total = inclusive ? taxable + delivery : taxable + vat + delivery;

  const saleItems: OrderItem[] = lineCents.map((line, i) => ({
    ...items[0],
    id: `sale-item-${String(i).padStart(2, "0")}`,
    productId: `sale-product-${String(i).padStart(2, "0")}`,
    nameEn: `Line ${i}`,
    quantity: 1 + int(rnd, 2),
    lineTotal: cents(line),
    unitBasePrice: cents(line),
    discountAmount: cents(rnd() < 0.25 ? pick(rnd, [1, 100, 500]) : 0),
  }));

  return {
    order: {
      ...order,
      discountAmount: cents(discount),
      subtotal: cents(subtotal),
      serviceChargeAmount: cents(serviceCharge),
      deliveryFee: cents(delivery),
      vatRateSnapshot: rate,
      vatAmount: cents(vat),
      total: cents(total),
    },
    items: saleItems,
    taxCodes: saleItems.map((saleItem) => taxCode(saleItem.productId)),
    payments: [payment({ id: "p1", method: "cash", amount: cents(total) })],
    feeLines,
    previousUuid: "c".repeat(64),
    deviceSerial: "POS-001",
  };
}

describe(`sale allocation hammer (LCG seed ${SALE_SEED}, deterministic)`, () => {
  it(`holds every invariant over ${SALE_CASES.toLocaleString()} degenerate sales`, () => {
    const rnd = lcg(SALE_SEED);
    const seen = { built: 0, refused: 0, zeroWeightDiscount: 0, nonBearingWithVat: 0, zeroVat: 0, inclusive: 0 };

    for (let n = 0; n < SALE_CASES; n++) {
      const input = generateSaleCase(rnd);
      const where = `case ${n}: ${JSON.stringify(input.order)} / ${JSON.stringify(input.items.map((i) => [i.lineTotal, i.quantity, i.discountAmount]))}`;
      const rate = input.order.vatRateSnapshot;

      if (input.items.some((i) => isZeroDecimal(i.lineTotal)) && !isZeroDecimal(input.order.discountAmount)) {
        seen.zeroWeightDiscount++;
      }
      if (!isZeroDecimal(input.order.deliveryFee) && !isZeroDecimal(input.order.vatAmount)) seen.nonBearingWithVat++;
      if (isZeroDecimal(input.order.vatAmount)) seen.zeroVat++;

      let doc: FiscalDocument;
      try {
        doc = buildReceipt(input);
        // The wire's own equations — totalAmount, taxTotals, totalSale and the
        // per-line rule 42 — on the document we would actually transmit.
        toWireReceipt(doc, wireCtx);
      } catch (err) {
        // The ONLY tolerated failure is a NAMED one. A bare Error would mean an
        // allocation could not honour its target.
        expect(err, where).toBeInstanceOf(FiscalDocumentError);
        seen.refused++;
        continue;
      }
      seen.built++;
      if (compareDecimal(input.order.total, addDecimal("x", input.order.subtotal, input.order.serviceChargeAmount ?? "0.00", input.order.deliveryFee)) === 0) {
        seen.inclusive++;
      }

      // 1. NO NEGATIVE BASE. A line's netSale — and the totalSale it is derived
      //    from — is money that was actually charged; a discount cent landing on
      //    a line that weighed nothing used to push this below zero.
      for (const line of doc.lines) {
        expect(compareDecimal(line.lineTotal, "0"), `${where} (netSale ${line.lineTotal})`).toBeGreaterThanOrEqual(0);
        expect(compareDecimal(addDecimal("totalSale", line.lineTotal, line.discountAmount), "0"), where)
          .toBeGreaterThanOrEqual(0);
      }

      // 2. Σ LINE VAT == orders.vatAmount, to the cent — the figure ETA
      //    re-derives taxTotals from. A cent dropped on a non-bearing line used
      //    to break this and refuse the whole sale.
      const lineVat = sumDecimal("vat", doc.lines.flatMap((line) => line.taxes.map((tax) => tax.amount)));
      expect(lineVat, where).toBe(isZeroDecimal(input.order.vatAmount) ? "0.00" : input.order.vatAmount);
      if (isZeroDecimal(input.order.vatAmount)) expect(doc.taxTotals, where).toEqual([]);

      // 3. NO LINE ABOVE ITS RULE-42 CAPACITY, asserted here and not merely
      //    delegated to the wire.
      for (const line of doc.lines) {
        for (const tax of line.taxes) {
          expect(compareDecimal(tax.amount, "0"), where).toBeGreaterThan(0);
          const capacity = lineTaxCapacity(line.lineTotal, rate, "net");
          const drift = subtractDecimal("drift", tax.amount, capacity);
          expect(compareDecimal(drift.startsWith("-") ? drift.slice(1) : drift, "0.5"), `${where} (tax ${tax.amount} vs ${capacity})`)
            .toBeLessThanOrEqual(0);
        }
      }

      // 4. Deterministic — the same sale must always hash to the same document.
      if (n % 10 === 0) expect(buildReceipt(input), where).toEqual(doc);
    }

    // The hammer is only worth committing if it actually reaches the corners —
    // and if it is mostly BUILDING documents rather than refusing them, which a
    // vacuous generator would not.
    expect(seen.built).toBeGreaterThan(SALE_CASES * 0.9);
    expect(seen.zeroWeightDiscount).toBeGreaterThan(100);
    expect(seen.nonBearingWithVat).toBeGreaterThan(100);
    expect(seen.zeroVat).toBeGreaterThan(100);
    expect(seen.inclusive).toBeGreaterThan(100);
  });
});

describe("FiscalDocumentError family", () => {
  // Task 5 maps `instanceof FiscalDocumentError` to a "failed" submission row
  // with no retry, and switches on `code` for owner-facing alerts — so both
  // the base class and the exact code strings are a contract, not decoration.
  const errors: FiscalDocumentError[] = [
    new MissingTaxCodeError("p1"),
    new FeeLineConfigMissingError("serviceCharge", "20.00"),
    new IrreconcilableOrderError("o1", "detail"),
    new EmptyReturnReceiptError("r1"),
    new RefundLineOrphanError("rl1", "oi1"),
    new EtaTotalsMismatchError("1.00", "2.00", "equation"),
    new UnsupportedTaxTypeError("T4"),
    new MissingTaxSubTypeError("T1", 0),
    new MissingReferenceUuidError(),
    new BuyerIdRequiredError("B", "10.00", "0", ["name"]),
    new DisproportionateRefundLineError("r1", "10.00", "0.56", "1.32"),
    new NonPositiveLineTaxError(0, "T1", "-1.00"),
  ];

  it("every member extends the base and is a real Error", () => {
    for (const err of errors) {
      expect(err).toBeInstanceOf(FiscalDocumentError);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toBe("");
    }
  });

  it("pins each stable kebab-case code", () => {
    expect(errors.map((err) => err.code)).toEqual([
      "missing-tax-code",
      "fee-line-config-missing",
      "irreconcilable-order",
      "empty-return-receipt",
      "refund-line-orphan",
      "eta-totals-mismatch",
      "unsupported-tax-type",
      "missing-tax-sub-type",
      "missing-reference-uuid",
      "buyer-id-required",
      "disproportionate-refund-line",
      "non-positive-line-tax",
    ]);
  });

  it("keeps codes unique, so the worker can switch on them", () => {
    const codes = errors.map((err) => err.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("carries every real build failure through the family", () => {
    // The paths that actually throw, not just constructed instances.
    const thrown = [
      () => buildReceipt({ ...saleInput, taxCodes: [] }),
      () => buildReceipt({ ...saleInput, feeLines: {} }),
      () => buildReceipt({ ...saleInput, order: { ...order, total: "999.99" } }),
      () => buildReturnReceipt({ ...refundInput, lines: [] }),
      () => buildReturnReceipt(disproportionateRefund),
      () => toWireReceipt(buildReceipt({ ...saleInput, taxCodes: [taxCode(PRODUCT_A, { taxType: "T4" }), taxCode(PRODUCT_B)] }), wireCtx),
    ];
    for (const run of thrown) {
      expect(run).toThrow(FiscalDocumentError);
    }
  });

  it("has ONE member with no reachable throw site, and says which", () => {
    // `NonPositiveLineTaxError` is unreachable from stored figures: both
    // builders OMIT a zero-amount taxableItems entry rather than emitting one,
    // and `refund-vat.ts` floors every stored line VAT at zero, so nothing can
    // hand the wire a non-positive amount. It is asserted by DIRECT
    // CONSTRUCTION above and by a hand-tampered document in `toWireReceipt —
    // per-line tax equation`, which is the honest coverage: the guard exists
    // for a future allocation bug, not for a path that exists today.
    const err = new NonPositiveLineTaxError(2, "T1", "0.00");
    expect(err).toBeInstanceOf(FiscalDocumentError);
    expect(err.message).toContain("itemData[2].taxableItems[T1].amount is 0.00");
    expect(err.message).toContain("rule 42");
  });
});
