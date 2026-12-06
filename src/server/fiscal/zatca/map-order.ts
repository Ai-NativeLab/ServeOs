import type { Order, OrderItem } from "@/server/ordering/schema";
import type { RefundLine } from "@/server/pos/refund-schema";
import type { FiscalDocLine, FiscalDocument, FiscalRefundInput, FiscalSaleInput, FiscalTaxAmount } from "../provider";
import { FiscalDocumentError } from "../errors";
import {
  addDecimal, allocateLargestRemainder, compareDecimal, divideDecimal, isZeroDecimal, multiplyDecimal,
  subtractDecimal, sumDecimal, absDecimal,
} from "../decimal";
import { ZATCA_CURRENCY, type ZatcaInvoiceData, type ZatcaLine, type ZatcaParty, type ZatcaVatCategory } from "./ubl";

/**
 * ServeOS sale / refund -> the money split of a ZATCA document.
 *
 * STORED FIGURES ARE MAPPED, NEVER RECOMPUTED. `orders.subtotal`, `vat_amount`,
 * `vat_rate_snapshot`, `service_charge_amount` and `total` were produced by
 * `src/lib/order-totals.ts` and are what the customer paid. This module derives
 * only how they SPLIT across lines (largest-remainder, via `../decimal`), then
 * checks ZATCA's own identities on the result and refuses — permanently, with a
 * named error — when the stored figures cannot satisfy them. A legal tax
 * document is never made to add up by adjusting a number.
 *
 * Two layers, so the provider contract stays wire-agnostic exactly as it is for
 * ETA:
 *   buildSimplifiedInvoiceDocument / buildCreditNoteDocument -> `FiscalDocument`
 *   toZatcaInvoiceData                                        -> the UBL builder's input
 *
 * V1 LIMITS (design spec §4.4–4.5), each a refusal rather than a guess:
 *   - every line is VAT category `S` at the order's snapshot rate;
 *   - an order sold with VAT off cannot be issued (a zero-rated or exempt line
 *     needs a `VATEX-SA-*` reason code this version does not model);
 *   - an order with a delivery fee cannot be issued, because ServeOS adds the
 *     delivery fee AFTER VAT and a Saudi invoice must state a VAT treatment for
 *     every charge on it.
 */

export class ZatcaDeliveryFeeUnsupportedError extends FiscalDocumentError {
  readonly code = "zatca-delivery-fee-unsupported";
  constructor(readonly orderId: string, readonly deliveryFee: string) {
    super(
      `fiscal: order ${orderId} carries a delivery fee of ${deliveryFee}, which ServeOS charges outside its VAT base. ` +
        "A ZATCA invoice must state a VAT category for every charge and none can be assumed for it — " +
        "delivery fees must be brought inside the taxable base for Saudi tenants before such an order can be invoiced.",
    );
    this.name = "ZatcaDeliveryFeeUnsupportedError";
  }
}

export class ZatcaVatDisabledError extends FiscalDocumentError {
  readonly code = "zatca-vat-disabled";
  constructor(readonly orderId: string) {
    super(
      `fiscal: order ${orderId} was sold with no VAT. A ZATCA invoice line without VAT must be zero-rated, exempt or ` +
        "out of scope, each with a VATEX-SA reason code this version does not issue — enable 15% VAT in the tenant's tax settings.",
    );
    this.name = "ZatcaVatDisabledError";
  }
}

export class ZatcaIrreconcilableError extends FiscalDocumentError {
  readonly code = "zatca-irreconcilable";
  constructor(readonly subject: string, readonly detail: string) {
    super(`fiscal: ${subject} cannot be issued as a ZATCA document — ${detail}`);
    this.name = "ZatcaIrreconcilableError";
  }
}

const VAT_CATEGORY: ZatcaVatCategory = "S";
/** UN/ECE Rec. 20 "piece" — the unit the official sample uses for countable goods. */
const UNIT_CODE = "PCE";
const UNIT_PRICE_SCALE = 6;
const SERVICE_CHARGE_NAME = "رسوم الخدمة | Service charge";
/** BR-CO-17 compares a category's tax with rate x taxable "rounded to two
 *  decimals"; ZATCA reports a miss as a WARNING. One halala is what an
 *  inclusive price can lose going gross -> net -> tax; anything more is wrong data. */
const VAT_TOLERANCE = "0.01";

/**
 * `a / b` rounded half-up to `scale` places, for operands of ANY scale.
 *
 * `divideDecimal` (`../decimal`) requires its result scale to be at least the
 * dividend's — it is written for ETA's fixed-scale amounts — and throws a bare
 * `RangeError` otherwise. Postgres `numeric` columns carry whatever scale they
 * were written with ("15.00" for a rate, "100.0000" for an amount), so here the
 * dividend is first made an integer and the divisor scaled to match.
 */
function quotient(field: string, a: string, b: string, scale: number): string {
  const dot = a.indexOf(".");
  if (dot === -1 || a.length - dot - 1 <= scale) return divideDecimal(field, a, b, scale);
  const shift = `1${"0".repeat(a.length - dot - 1)}`;
  return divideDecimal(field, a.replace(".", ""), multiplyDecimal(field, b, shift), scale);
}

/** Any decimal numeral -> exactly two places, half-up. Postgres `numeric`
 *  returns "115" and "16.5" as readily as "115.00". */
function money(field: string, value: string): string {
  return quotient(field, value, "1", 2);
}

/** Largest-remainder split of `total` over the positive `weights`; zero-weight
 *  positions get zero. */
function share(field: string, total: string, weights: string[]): string[] {
  if (isZeroDecimal(total)) return weights.map(() => "0.00");
  const taking = weights.map((weight, index) => ({ weight, index })).filter((w) => compareDecimal(w.weight, "0") > 0);
  if (taking.length === 0) return weights.map(() => "0.00");
  const parts = allocateLargestRemainder(field, total, taking.map((w) => w.weight));
  const byIndex = new Map(taking.map((w, position) => [w.index, parts[position]]));
  return weights.map((_, index) => byIndex.get(index) ?? "0.00");
}

type Draft = { internalCode: string; description: string; quantity: number; gross: string };

function assertRate(subject: string, taxable: string, vat: string, rate: string): void {
  const expected = quotient("VAT at rate", multiplyDecimal("VAT at rate", taxable, rate), "100", 2);
  const gap = absDecimal(subtractDecimal("VAT gap", expected, vat));
  if (compareDecimal(gap, VAT_TOLERANCE) > 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `VAT ${vat} is not ${rate}% of the taxable amount ${taxable} (that would be ${expected}); ZATCA rule BR-CO-17`,
    );
  }
}

/**
 * Turns priced drafts into document lines.
 *
 * `amounts` are what the drafts sum to as STORED — VAT-inclusive when
 * `inclusive`, net otherwise — and `vat` is the stored VAT to spread over them.
 */
function toLines(subject: string, drafts: Draft[], vat: string, rate: string, inclusive: boolean): FiscalDocLine[] {
  const vats = share("line VAT", vat, drafts.map((draft) => draft.gross));
  const lines = drafts.map((draft, index): FiscalDocLine => {
    const net = inclusive ? subtractDecimal("line net", draft.gross, vats[index]) : draft.gross;
    return {
      itemCode: draft.internalCode,
      internalCode: draft.internalCode,
      // ETA's code-list discriminator. ZATCA has no such concept and never reads
      // it; the shared line type makes it mandatory (design spec §10, warts).
      codeSource: "egs",
      taxType: VAT_CATEGORY,
      taxSubType: null,
      unitType: UNIT_CODE,
      description: draft.description,
      quantity: draft.quantity,
      unitPrice: divideDecimal("unit price", net, String(draft.quantity), UNIT_PRICE_SCALE)
        .replace(/(\.\d\d\d*?)0+$/, "$1"),
      discountAmount: "0.00",
      taxes: [{ taxType: VAT_CATEGORY, taxSubType: null, rate, amount: vats[index] }],
      lineTotal: net,
    };
  });
  assertRate(subject, sumDecimal("taxable", lines.map((line) => line.lineTotal)), vat, rate);
  return lines;
}

function taxTotals(lines: FiscalDocLine[], rate: string): FiscalTaxAmount[] {
  return [{
    taxType: VAT_CATEGORY, taxSubType: null, rate,
    amount: sumDecimal("VAT total", lines.map((line) => line.taxes[0].amount)),
  }];
}

type SaleSplit = { lines: FiscalDocLine[]; inclusive: boolean; taxable: string; vat: string; total: string; rate: string };

function splitSale(order: Order, items: OrderItem[]): SaleSplit {
  const subject = `order ${order.id}`;
  if (!isZeroDecimal(order.deliveryFee)) throw new ZatcaDeliveryFeeUnsupportedError(order.id, order.deliveryFee);
  const rate = order.vatRateSnapshot;
  const vat = money("orders.vatAmount", order.vatAmount);
  if (compareDecimal(rate, "0") <= 0 || isZeroDecimal(vat)) throw new ZatcaVatDisabledError(order.id);
  if (items.length === 0) throw new ZatcaIrreconcilableError(subject, "it has no lines");

  const subtotal = money("orders.subtotal", order.subtotal);
  const serviceCharge = money("orders.serviceChargeAmount", order.serviceChargeAmount ?? "0");
  const total = money("orders.total", order.total);
  const taxable = addDecimal("taxable", subtotal, serviceCharge);

  // Which way was this order priced? The stored total says: it either includes
  // the stored VAT on top of the taxable amount, or it IS the taxable amount.
  const inclusive = compareDecimal(total, taxable) === 0;
  if (!inclusive && compareDecimal(total, addDecimal("total", taxable, vat)) !== 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `stored total ${total} is neither subtotal + service charge (${taxable}) nor that plus VAT ${vat}`,
    );
  }

  // The order-level discount is whatever separates the line totals from the
  // stored subtotal; it is spread over the lines rather than stated as a
  // document allowance, so each line's net is what was actually charged for it.
  const lineTotals = items.map((item) => money("order_items.lineTotal", item.lineTotal));
  const orderDiscount = subtractDecimal("order discount", sumDecimal("line totals", lineTotals), subtotal);
  if (compareDecimal(orderDiscount, "0") < 0) {
    throw new ZatcaIrreconcilableError(subject, `line totals add up to less than the stored subtotal ${subtotal}`);
  }
  const discounts = share("order discount", orderDiscount, lineTotals);
  const drafts: Draft[] = items.map((item, index) => ({
    internalCode: item.productId,
    description: item.nameAr || item.nameEn,
    quantity: item.quantity,
    gross: subtractDecimal("line amount", lineTotals[index], discounts[index]),
  }));
  if (!isZeroDecimal(serviceCharge)) {
    drafts.push({ internalCode: "service-charge", description: SERVICE_CHARGE_NAME, quantity: 1, gross: serviceCharge });
  }
  return { lines: toLines(subject, drafts, vat, rate, inclusive), inclusive, taxable, vat, total, rate };
}

function paymentMeans(method: string | null | undefined): string {
  // UNTDID 4461: 10 = in cash, 48 = bank card, 1 = instrument not defined.
  if (method === "cash") return "10";
  if (method === "card") return "48";
  return "1";
}

function documentFrom(
  docType: FiscalDocument["docType"], lines: FiscalDocLine[], rate: string, total: string, issuedAt: Date, method: string,
): FiscalDocument {
  return {
    docType,
    uuid: null,
    previousUuid: null,
    referenceUuid: null,
    referenceOldUuid: null,
    buyer: null,
    lines,
    subtotal: sumDecimal("subtotal", lines.map((line) => line.lineTotal)),
    discountTotal: "0.00",
    feesTotal: "0.00",
    taxTotals: taxTotals(lines, rate),
    total,
    paymentMethodCode: method,
    currency: ZATCA_CURRENCY,
    issuedAt: issuedAt.toISOString(),
  };
}

/** A sale as a simplified tax invoice (B2C). `docType` is `e_receipt`, the
 *  shared contract's name for "the consumer's document". */
export function buildSimplifiedInvoiceDocument(input: FiscalSaleInput): FiscalDocument {
  const split = splitSale(input.order, input.items);
  const tender = input.payments.length > 0
    ? input.payments.reduce((best, payment) => (compareDecimal(payment.amount, best.amount) > 0 ? payment : best)).method
    : input.order.paymentMethod;
  return documentFrom("e_receipt", split.lines, split.rate, split.total, input.order.placedAt, paymentMeans(tender));
}

function refundDrafts(lines: RefundLine[], items: OrderItem[], refundId: string): Draft[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return lines.map((line) => {
    const item = byId.get(line.orderItemId);
    if (!item) {
      throw new ZatcaIrreconcilableError(`refund ${refundId}`, `a refund line names order item ${line.orderItemId}, which is not on the order`);
    }
    return {
      internalCode: item.productId,
      description: item.nameAr || item.nameEn,
      quantity: line.quantity,
      gross: money("refund_lines.amount", line.amount),
    };
  });
}

/**
 * A refund as a simplified credit note. Amounts are POSITIVE — type code 381
 * carries the sign.
 *
 * `refund_lines.amount` is VAT-inclusive for some refunds and net for others
 * (it follows how the sale was priced), and a full refund may store no lines at
 * all. So the basis is not assumed: the lines must add up either to the money
 * returned (`total_amount`) or to that less its VAT, and the refund is refused
 * when they do neither.
 */
export function buildCreditNoteDocument(input: FiscalRefundInput): FiscalDocument {
  const { refund, order } = input;
  const subject = `refund ${refund.id}`;
  const total = money("refunds.totalAmount", refund.totalAmount);
  const vat = money("refunds.vatAmount", refund.vatAmount);
  const method = paymentMeans(order.paymentMethod);

  if (input.lines.length === 0) {
    // A headerless full refund names no items. It can be itemised only when it
    // returns the whole sale — then the credit note is the invoice, mirrored.
    const sale = splitSale(order, input.items);
    if (compareDecimal(total, sale.total) !== 0 || compareDecimal(vat, sale.vat) !== 0) {
      throw new ZatcaIrreconcilableError(
        subject,
        `it names no items and returns ${total} (VAT ${vat}) of a sale of ${sale.total} (VAT ${sale.vat}); ` +
          "a credit note must list what is being credited — itemise the refund",
      );
    }
    return documentFrom("return_receipt", sale.lines, sale.rate, total, refund.createdAt, method);
  }

  const rate = order.vatRateSnapshot;
  if (compareDecimal(rate, "0") <= 0 || isZeroDecimal(vat)) throw new ZatcaVatDisabledError(order.id);
  const drafts = refundDrafts(input.lines, input.items, refund.id);
  const stated = sumDecimal("refund lines", drafts.map((draft) => draft.gross));
  const net = subtractDecimal("refund net", total, vat);
  const inclusive = compareDecimal(stated, total) === 0;
  if (!inclusive && compareDecimal(stated, net) !== 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `its lines add up to ${stated}, which is neither the amount returned (${total}) nor that less VAT (${net})`,
    );
  }
  return documentFrom("return_receipt", toLines(subject, drafts, vat, rate, inclusive), rate, total, refund.createdAt, method);
}

/** Saudi Arabia is UTC+3 all year (no daylight saving). `IssueTime` without a
 *  zone suffix is read as KSA local time (XML Implementation Standard BR-KSA-70). */
const KSA_OFFSET_MS = 3 * 60 * 60 * 1000;

export function ksaDateTime(at: Date): { date: string; time: string } {
  const local = new Date(at.getTime() + KSA_OFFSET_MS).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 19) };
}

/** Everything a ZATCA document carries that is not money. */
export type ZatcaDocumentContext = {
  profile: ZatcaInvoiceData["profile"];
  documentType: ZatcaInvoiceData["documentType"];
  invoiceNumber: string;
  uuid: string;
  icv: number;
  previousInvoiceHash: string;
  seller: ZatcaParty;
  buyer?: ZatcaParty;
  paymentMeansCode?: string;
  billingReference?: string;
  noteReason?: string;
};

/** `15` -> `15.00`, as the official sample writes a percentage. */
function percent(rate: string): string {
  return money("VAT rate", rate);
}

export function toZatcaInvoiceData(doc: FiscalDocument, context: ZatcaDocumentContext): ZatcaInvoiceData {
  const lines: ZatcaLine[] = doc.lines.map((line, index) => {
    const vatAmount = line.taxes[0]?.amount ?? "0.00";
    return {
      id: String(index + 1),
      name: line.description,
      quantity: String(line.quantity),
      unitCode: line.unitType,
      unitPrice: line.unitPrice,
      lineNet: line.lineTotal,
      vatAmount,
      lineWithVat: addDecimal("line with VAT", line.lineTotal, vatAmount),
      category: line.taxType as ZatcaVatCategory,
      percent: percent(line.taxes[0]?.rate ?? "0"),
    };
  });
  const lineExtension = sumDecimal("line extension", lines.map((line) => line.lineNet));
  const vatTotal = sumDecimal("VAT total", lines.map((line) => line.vatAmount));
  const taxInclusive = addDecimal("tax inclusive", lineExtension, vatTotal);
  // The one place the split meets the stored total again: what ZATCA will be
  // told the customer paid must be what the customer paid.
  if (compareDecimal(taxInclusive, doc.total) !== 0) {
    throw new ZatcaIrreconcilableError(
      `document ${context.invoiceNumber}`,
      `its lines come to ${taxInclusive} including VAT but the stored total is ${doc.total}`,
    );
  }
  const { date, time } = ksaDateTime(new Date(doc.issuedAt));
  return {
    profile: context.profile,
    documentType: context.documentType,
    invoiceNumber: context.invoiceNumber,
    uuid: context.uuid,
    issueDate: date,
    issueTime: time,
    icv: context.icv,
    previousInvoiceHash: context.previousInvoiceHash,
    seller: context.seller,
    ...(context.buyer ? { buyer: context.buyer } : {}),
    ...(context.billingReference ? { billingReference: context.billingReference } : {}),
    ...(context.noteReason ? { noteReason: context.noteReason } : {}),
    paymentMeansCode: context.paymentMeansCode ?? doc.paymentMethodCode,
    vatTotal,
    taxSubtotals: [{
      taxableAmount: lineExtension, taxAmount: vatTotal, category: VAT_CATEGORY, percent: percent(doc.taxTotals[0]?.rate ?? "0"),
    }],
    totals: { lineExtension, taxExclusive: lineExtension, taxInclusive, payable: taxInclusive },
    lines,
  };
}
