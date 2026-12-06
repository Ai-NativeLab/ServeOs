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
 * WHAT THE CUSTOMER PAID IS NEVER CHANGED. `orders.total` / `refunds.total_amount`
 * is the document's amount payable, always. What this module derives is the
 * split ZATCA's rules require of it, in exact decimal arithmetic, half-up
 * (XML Implementation Standard §10):
 *
 *   taxable  = sum of line nets
 *   VAT      = taxable x rate / 100, rounded half-up           (BR-CO-17, exactly)
 *   total with VAT = taxable + VAT
 *   payable  = total with VAT + rounding amount (BT-114)       (BR-CO-16)
 *
 * WHY A ROUNDING AMOUNT EXISTS. A price that INCLUDES VAT cannot always be
 * split into a net and a tax that both round exactly: 0.50 including 15% is
 * 0.43 net, and 15% of 0.43 is 0.06 — 0.49. No two-decimal net fixes that. The
 * missing halala is stated as the document's rounding amount; it is never
 * folded into a tax figure that would then break BR-CO-17. A rounding amount is
 * at most 0.01 by construction, and anything larger means the stored figures do
 * not describe this sale — the document is refused, permanently, with a named
 * error.
 *
 * For a VAT-exclusive sale priced by `src/lib/order-totals.ts` the rounding
 * amount is zero: that module rounds the same product the same way.
 *
 * Two layers, so the provider contract stays wire-agnostic exactly as it is for
 * ETA:
 *   buildSimplifiedInvoiceDocument / buildCreditNoteDocument -> `FiscalDocument`
 *   toZatcaInvoiceData                                        -> the UBL builder's input
 *
 * V1 LIMITS (design spec §4.4–4.5), each a refusal rather than a guess:
 *   - every line is VAT category `S` at the order's snapshot rate;
 *   - an order sold with VAT off cannot be issued (a zero-rated or exempt line
 *     needs a `VATEX-SA-*` reason code this version does not model).
 *
 * THE DELIVERY FEE is charged by ServeOS outside its VAT base. For a Saudi
 * tenant it is issued as a standard-rated line whose VAT is INSIDE the fee, so
 * the customer-facing total does not change (`deliveryFeeVat:
 * "standard_inclusive"`, the default — owner and tax adviser to confirm). A
 * tenant whose setting is explicitly `not_decided` has such orders refused.
 */

/** How a Saudi tenant's delivery fee is treated for VAT — a tenant setting
 *  (`zatca_tenant_config.delivery_fee_vat`). */
export type ZatcaDeliveryFeeVat = "standard_inclusive" | "not_decided";

export type ZatcaMappingOptions = { deliveryFeeVat?: ZatcaDeliveryFeeVat };

export class ZatcaDeliveryFeeUndecidedError extends FiscalDocumentError {
  readonly code = "zatca-delivery-fee-undecided";
  constructor(readonly orderId: string, readonly deliveryFee: string) {
    super(
      `fiscal: order ${orderId} carries a delivery fee of ${deliveryFee} and this tenant's VAT treatment of delivery fees ` +
        "is marked not decided. Choose it in the ZATCA settings; the invoice is issued automatically once it is set.",
    );
    this.name = "ZatcaDeliveryFeeUndecidedError";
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
/** UN/ECE Rec. 20 "piece" — the unit the official samples use for countable goods. */
const UNIT_CODE = "PCE";
const UNIT_PRICE_SCALE = 6;
const SERVICE_CHARGE_NAME = "رسوم الخدمة | Service charge";
const DELIVERY_FEE_NAME = "رسوم التوصيل | Delivery fee";
/** The most a rounding amount (BT-114) can be when the figures are sound. */
const MAX_ROUNDING = "0.01";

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

/** VAT on a net amount: `net x rate / 100`, half-up to the halala. */
function vatOn(net: string, rate: string): string {
  return quotient("VAT", multiplyDecimal("VAT", net, rate), "100", 2);
}

/** The net inside a VAT-inclusive amount: `gross x 100 / (100 + rate)`, half-up. */
function netOf(gross: string, rate: string): string {
  return quotient("net of VAT", multiplyDecimal("net of VAT", gross, "100"), addDecimal("net of VAT", "100", rate), 2);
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

/** One charge on the document, at the amount ServeOS stored for it. */
type Draft = {
  internalCode: string;
  description: string;
  quantity: number;
  amount: string;
  /** Whether `amount` already contains its VAT. */
  includesVat: boolean;
};

/**
 * Drafts -> document lines, and the check that they describe `payable`.
 *
 * VAT-inclusive drafts are netted TOGETHER (one division for their sum, shared
 * out by largest remainder) rather than one by one, so the rounding of many
 * small lines cannot accumulate.
 */
function toLines(subject: string, drafts: Draft[], rate: string, payable: string): FiscalDocLine[] {
  const inclusive = drafts.map((draft) => (draft.includesVat ? draft.amount : "0.00"));
  const inclusiveNets = share("net of VAT", netOf(sumDecimal("VAT-inclusive amounts", inclusive), rate), inclusive);
  const nets = drafts.map((draft, index) => (draft.includesVat ? inclusiveNets[index] : draft.amount));
  const taxable = sumDecimal("taxable", nets);
  const vat = vatOn(taxable, rate);
  const vats = share("line VAT", vat, nets);

  const rounding = subtractDecimal("rounding amount", payable, addDecimal("total with VAT", taxable, vat));
  if (compareDecimal(absDecimal(rounding), MAX_ROUNDING) > 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `its lines come to ${taxable} plus ${rate}% VAT ${vat}, but ${payable} was charged — a difference of ${rounding}, ` +
        "which is more than rounding can explain",
    );
  }
  return drafts.map((draft, index): FiscalDocLine => ({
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
    unitPrice: divideDecimal("unit price", nets[index], String(draft.quantity), UNIT_PRICE_SCALE)
      .replace(/(\.\d\d\d*?)0+$/, "$1"),
    discountAmount: "0.00",
    taxes: [{ taxType: VAT_CATEGORY, taxSubType: null, rate, amount: vats[index] }],
    lineTotal: nets[index],
  }));
}

function taxTotals(lines: FiscalDocLine[], rate: string): FiscalTaxAmount[] {
  return [{
    taxType: VAT_CATEGORY, taxSubType: null, rate,
    amount: sumDecimal("VAT total", lines.map((line) => line.taxes[0].amount)),
  }];
}

type SaleSplit = { lines: FiscalDocLine[]; total: string; rate: string };

function splitSale(order: Order, items: OrderItem[], options: ZatcaMappingOptions): SaleSplit {
  const subject = `order ${order.id}`;
  const rate = order.vatRateSnapshot;
  const storedVat = money("orders.vatAmount", order.vatAmount);
  if (compareDecimal(rate, "0") <= 0 || isZeroDecimal(storedVat)) throw new ZatcaVatDisabledError(order.id);
  if (items.length === 0) throw new ZatcaIrreconcilableError(subject, "it has no lines");
  const deliveryFee = money("orders.deliveryFee", order.deliveryFee);
  if (!isZeroDecimal(deliveryFee) && options.deliveryFeeVat === "not_decided") {
    throw new ZatcaDeliveryFeeUndecidedError(order.id, deliveryFee);
  }

  const subtotal = money("orders.subtotal", order.subtotal);
  const serviceCharge = money("orders.serviceChargeAmount", order.serviceChargeAmount ?? "0");
  const total = money("orders.total", order.total);
  const charged = addDecimal("charged", subtotal, serviceCharge, deliveryFee);

  // Which way was this order priced? The stored total says: its prices either
  // already contain the VAT, or the stored VAT was added on top of them.
  const pricesIncludeVat = compareDecimal(total, charged) === 0;
  if (!pricesIncludeVat && compareDecimal(total, addDecimal("total", charged, storedVat)) !== 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `stored total ${total} is neither subtotal + service charge + delivery (${charged}) nor that plus VAT ${storedVat}`,
    );
  }

  // The order-level discount is whatever separates the line totals from the
  // stored subtotal; it is spread over the lines rather than stated as a
  // document allowance, so each line's amount is what was actually charged for it.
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
    amount: subtractDecimal("line amount", lineTotals[index], discounts[index]),
    includesVat: pricesIncludeVat,
  }));
  if (!isZeroDecimal(serviceCharge)) {
    drafts.push({
      internalCode: "service-charge", description: SERVICE_CHARGE_NAME, quantity: 1, amount: serviceCharge,
      includesVat: pricesIncludeVat,
    });
  }
  if (!isZeroDecimal(deliveryFee)) {
    // Always VAT-inclusive, whatever the order's own pricing: ServeOS adds the
    // delivery fee after VAT, so the amount the customer saw IS the gross.
    drafts.push({ internalCode: "delivery-fee", description: DELIVERY_FEE_NAME, quantity: 1, amount: deliveryFee, includesVat: true });
  }
  return { lines: toLines(subject, drafts, rate, total), total, rate };
}

function paymentMeans(method: string | null | undefined): string {
  // UNTDID 4461: 10 = in cash, 48 = bank card, 1 = instrument not defined.
  if (method === "cash") return "10";
  if (method === "card") return "48";
  return "1";
}

function documentFrom(
  docType: FiscalDocument["docType"], lines: FiscalDocLine[], rate: string, total: string, occurredAt: Date, method: string,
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
    // What the customer paid — the document's amount payable.
    total,
    paymentMethodCode: method,
    currency: ZATCA_CURRENCY,
    // When the sale / refund happened. NOT the invoice's issue date: that is the
    // moment the document is signed, supplied to `toZatcaInvoiceData`.
    issuedAt: occurredAt.toISOString(),
  };
}

/** A sale as a simplified tax invoice (B2C). `docType` is `e_receipt`, the
 *  shared contract's name for "the consumer's document". */
export function buildSimplifiedInvoiceDocument(input: FiscalSaleInput, options: ZatcaMappingOptions = {}): FiscalDocument {
  const split = splitSale(input.order, input.items, options);
  const tender = input.payments.length > 0
    ? input.payments.reduce((best, payment) => (compareDecimal(payment.amount, best.amount) > 0 ? payment : best)).method
    : input.order.paymentMethod;
  return documentFrom("e_receipt", split.lines, split.rate, split.total, input.order.placedAt, paymentMeans(tender));
}

function refundDrafts(lines: RefundLine[], items: OrderItem[], refundId: string, includesVat: boolean): Draft[] {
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
      amount: money("refund_lines.amount", line.amount),
      includesVat,
    };
  });
}

/**
 * A refund as a simplified credit note. Amounts are POSITIVE — type code 381
 * carries the sign, as in ZATCA's own credit-note sample.
 *
 * `refund_lines.amount` is VAT-inclusive for some refunds and net for others
 * (it follows how the sale was priced), and a full refund may store no lines at
 * all. So the basis is not assumed: the lines must add up either to the money
 * returned (`total_amount`) or to that less its VAT, and the refund is refused
 * when they do neither.
 */
export function buildCreditNoteDocument(input: FiscalRefundInput, options: ZatcaMappingOptions = {}): FiscalDocument {
  const { refund, order } = input;
  const subject = `refund ${refund.id}`;
  const total = money("refunds.totalAmount", refund.totalAmount);
  const method = paymentMeans(order.paymentMethod);

  if (input.lines.length === 0) {
    // A headerless full refund names no items. It can be itemised only when it
    // returns the whole sale — then the credit note is the invoice, mirrored.
    const sale = splitSale(order, input.items, options);
    if (compareDecimal(total, sale.total) !== 0) {
      throw new ZatcaIrreconcilableError(
        subject,
        `it names no items and returns ${total} of a sale of ${sale.total}; a credit note must list what is being ` +
          "credited — itemise the refund",
      );
    }
    return documentFrom("return_receipt", sale.lines, sale.rate, total, refund.createdAt, method);
  }

  const rate = order.vatRateSnapshot;
  const storedVat = money("refunds.vatAmount", refund.vatAmount);
  if (compareDecimal(rate, "0") <= 0 || isZeroDecimal(storedVat)) throw new ZatcaVatDisabledError(order.id);
  const stated = sumDecimal("refund lines", input.lines.map((line) => money("refund_lines.amount", line.amount)));
  const net = subtractDecimal("refund net", total, storedVat);
  const includesVat = compareDecimal(stated, total) === 0;
  if (!includesVat && compareDecimal(stated, net) !== 0) {
    throw new ZatcaIrreconcilableError(
      subject,
      `its lines add up to ${stated}, which is neither the amount returned (${total}) nor that less VAT (${net})`,
    );
  }
  const drafts = refundDrafts(input.lines, input.items, refund.id, includesVat);
  return documentFrom("return_receipt", toLines(subject, drafts, rate, total), rate, total, refund.createdAt, method);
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
  /**
   * The moment this document is ISSUED — when it is signed and takes its place
   * in the sequence. It becomes `IssueDate` / `IssueTime` and QR tag 3, and it
   * is what the 24-hour reporting window is counted from. It is deliberately
   * not the order's `placedAt`: a web order paid a day after it was placed has
   * its tax invoice issued when it is paid, not backdated to the placement.
   */
  issuedAt: Date;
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
  const rate = doc.taxTotals[0]?.rate ?? "0";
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
  const subject = `document ${context.invoiceNumber}`;
  // BR-CO-17, with no tolerance: the category's VAT IS the rate of its taxable amount.
  if (compareDecimal(vatTotal, vatOn(lineExtension, rate)) !== 0) {
    throw new ZatcaIrreconcilableError(
      subject, `its VAT ${vatTotal} is not ${rate}% of its taxable amount ${lineExtension} (${vatOn(lineExtension, rate)})`,
    );
  }
  const taxInclusive = addDecimal("tax inclusive", lineExtension, vatTotal);
  const payable = money("payable", doc.total);
  const rounding = subtractDecimal("rounding amount", payable, taxInclusive);
  if (compareDecimal(absDecimal(rounding), MAX_ROUNDING) > 0) {
    throw new ZatcaIrreconcilableError(
      subject, `its lines come to ${taxInclusive} including VAT but ${payable} was charged`,
    );
  }
  const { date, time } = ksaDateTime(context.issuedAt);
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
    taxSubtotals: [{ taxableAmount: lineExtension, taxAmount: vatTotal, category: VAT_CATEGORY, percent: percent(rate) }],
    totals: {
      lineExtension, taxExclusive: lineExtension, taxInclusive,
      ...(isZeroDecimal(rounding) ? {} : { payableRounding: rounding }),
      payable,
    },
    lines,
  };
}
