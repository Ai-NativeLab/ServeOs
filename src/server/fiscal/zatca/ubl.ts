import { UBL_NS } from "./hash";

/**
 * The UBL 2.1 invoice ZATCA accepts, written directly in canonical form.
 *
 * ELEMENT ORDER, NAMES AND ATTRIBUTES ARE THE OFFICIAL SAMPLES'. `ubl.test.ts`
 * feeds this builder the content of ZATCA's own simplified invoice and of its
 * own credit note and requires the output to equal each document's hashed bytes
 * (indentation aside), so the order below is evidence, not recollection — it
 * covers `cac:BillingReference`, `cbc:InstructionNote`, `cac:Delivery`, the
 * document allowance and the totals. The one element no official sample
 * exercises is `cbc:PayableRoundingAmount`, placed where UBL 2.1's
 * `MonetaryTotalType` puts it (after `PrepaidAmount`, before `PayableAmount`).
 *
 * WHAT THIS RETURNS IS THE HASHED BODY: the invoice WITHOUT its three
 * hash-excluded elements (`ext:UBLExtensions`, the QR reference,
 * `cac:Signature`), with no inter-element whitespace, attributes in canonical
 * order and text canonically escaped. Its UTF-8 bytes are therefore exactly
 * what `invoiceHash` computes over the finished document; `assembleInvoice`
 * splices the excluded elements in without disturbing a byte of it.
 *
 * NO ARITHMETIC HAPPENS HERE. Every amount is a caller-supplied decimal string
 * and is written verbatim; `./map-order` owns the money.
 */

export type ZatcaAddress = {
  street: string;
  additionalStreet?: string;
  /** Seller: exactly 4 digits (BR-KSA-37). */
  buildingNumber: string;
  /** `cbc:CitySubdivisionName`. */
  district: string;
  city: string;
  /** Seller: exactly 5 digits (BR-KSA-66). */
  postalCode: string;
  /** ISO 3166-1 alpha-2. */
  countryCode: string;
};

export type ZatcaParty = {
  /** "Other ID" (BT-29 / BT-46), e.g. a commercial registration number. */
  otherId?: { scheme: string; value: string };
  address?: ZatcaAddress;
  vatNumber?: string;
  /** `cac:PartyLegalEntity/cbc:RegistrationName`. */
  name?: string;
};

/** UN/CEFACT 5305 subset ZATCA allows (BR-KSA-18). */
export type ZatcaVatCategory = "S" | "Z" | "E" | "O";

export type ZatcaLine = {
  id: string;
  name: string;
  quantity: string;
  /** UN/ECE Recommendation 20 unit code, e.g. `PCE`. */
  unitCode: string;
  /** Net unit price (BT-146). */
  unitPrice: string;
  /** Line net amount (BT-131). */
  lineNet: string;
  /** Line VAT amount (KSA-11). */
  vatAmount: string;
  /** Line amount with VAT (KSA-12) = `lineNet` + `vatAmount` (BR-KSA-51). */
  lineWithVat: string;
  category: ZatcaVatCategory;
  percent: string;
  /** `cac:Price/cac:AllowanceCharge` — a discount or charge inside the unit
   *  price. Optional; the official credit note carries a zero one. */
  priceAllowance?: { isCharge: boolean; reason: string; amount: string };
};

/** A document-level allowance (BG-20): `cac:AllowanceCharge` with
 *  `ChargeIndicator` false. */
export type ZatcaAllowance = {
  reason: string;
  amount: string;
  taxCategories: { category: ZatcaVatCategory; percent: string }[];
};

export type ZatcaTaxSubtotal = { taxableAmount: string; taxAmount: string; category: ZatcaVatCategory; percent: string };

export type ZatcaInvoiceData = {
  /** `simplified` = B2C, reported; `standard` = B2B, cleared. Positions 1–2 of
   *  `InvoiceTypeCode/@name` (KSA-2). */
  profile: "simplified" | "standard";
  documentType: "invoice" | "credit_note" | "debit_note";
  invoiceNumber: string;
  uuid: string;
  /** `YYYY-MM-DD`, KSA local date. */
  issueDate: string;
  /** `hh:mm:ss`, KSA local time (BR-KSA-70). */
  issueTime: string;
  icv: number;
  previousInvoiceHash: string;
  seller: ZatcaParty;
  buyer?: ZatcaParty;
  /** Supply date (KSA-5) — required on a standard invoice (BR-KSA-15). */
  deliveryDate?: string;
  /** The corrected invoice's number — credit/debit notes (BR-KSA-56). */
  billingReference?: string;
  /** Reason for issuing a credit/debit note (KSA-10, BR-KSA-17). */
  noteReason?: string;
  /** Free-text note (BT-22). */
  note?: { text: string; languageId?: string };
  /** UNTDID 4461, e.g. `10` cash, `48` bank card. */
  paymentMeansCode: string;
  allowances?: ZatcaAllowance[];
  /** Invoice total VAT amount (BT-110). */
  vatTotal: string;
  taxSubtotals: ZatcaTaxSubtotal[];
  totals: {
    lineExtension: string;
    taxExclusive: string;
    /** Invoice total with VAT (BT-112). */
    taxInclusive: string;
    allowanceTotal?: string;
    prepaid?: string;
    /**
     * Rounding amount (BT-114): what is added to the total with VAT to arrive at
     * the amount payable — `payable = taxInclusive - prepaid + payableRounding`
     * (BR-CO-16). Used when a VAT-inclusive price cannot be split into a net and
     * a tax that both round exactly: the halala is stated here, never hidden in
     * a tax amount that breaks BR-CO-17.
     */
    payableRounding?: string;
    payable: string;
  };
  lines: ZatcaLine[];
};

export const ZATCA_CURRENCY = "SAR";

const TYPE_CODES = { invoice: "388", credit_note: "381", debit_note: "383" } as const;
const SUBTYPES = { standard: "01", simplified: "02" } as const;

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#xD;");
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;").replace(/\n/g, "&#xA;").replace(/\r/g, "&#xD;");
}

/** One element. Attributes are sorted by name, which for unprefixed attributes
 *  IS canonical order. `content` is pre-built markup; use `text` for values. */
function el(name: string, content: string, attributes: Record<string, string> = {}): string {
  const rendered = Object.keys(attributes).sort()
    .map((key) => ` ${key}="${escapeAttribute(attributes[key])}"`).join("");
  return `<${name}${rendered}>${content}</${name}>`;
}

const text = (name: string, value: string, attributes?: Record<string, string>) => el(name, escapeText(value), attributes);
const amount = (name: string, value: string) => text(name, value, { currencyID: ZATCA_CURRENCY });

function address(value: ZatcaAddress): string {
  return el("cac:PostalAddress", [
    text("cbc:StreetName", value.street),
    value.additionalStreet ? text("cbc:AdditionalStreetName", value.additionalStreet) : "",
    text("cbc:BuildingNumber", value.buildingNumber),
    text("cbc:CitySubdivisionName", value.district),
    text("cbc:CityName", value.city),
    text("cbc:PostalZone", value.postalCode),
    el("cac:Country", text("cbc:IdentificationCode", value.countryCode)),
  ].join(""));
}

function party(wrapper: string, value: ZatcaParty | undefined): string {
  if (!value) return el(wrapper, "");
  return el(wrapper, el("cac:Party", [
    value.otherId
      ? el("cac:PartyIdentification", text("cbc:ID", value.otherId.value, { schemeID: value.otherId.scheme }))
      : "",
    value.address ? address(value.address) : "",
    value.vatNumber
      ? el("cac:PartyTaxScheme", text("cbc:CompanyID", value.vatNumber) + el("cac:TaxScheme", text("cbc:ID", "VAT")))
      : "",
    value.name ? el("cac:PartyLegalEntity", text("cbc:RegistrationName", value.name)) : "",
  ].join("")));
}

function taxCategory(category: ZatcaVatCategory, percent: string): string {
  return el("cac:TaxCategory", [
    text("cbc:ID", category, { schemeID: "UN/ECE 5305", schemeAgencyID: "6" }),
    text("cbc:Percent", percent),
    el("cac:TaxScheme", text("cbc:ID", "VAT", { schemeID: "UN/ECE 5153", schemeAgencyID: "6" })),
  ].join(""));
}

function allowance(value: ZatcaAllowance): string {
  return el("cac:AllowanceCharge", [
    text("cbc:ChargeIndicator", "false"),
    text("cbc:AllowanceChargeReason", value.reason),
    amount("cbc:Amount", value.amount),
    ...value.taxCategories.map((entry) => taxCategory(entry.category, entry.percent)),
  ].join(""));
}

function taxSubtotal(value: ZatcaTaxSubtotal): string {
  return el("cac:TaxSubtotal", [
    amount("cbc:TaxableAmount", value.taxableAmount),
    amount("cbc:TaxAmount", value.taxAmount),
    taxCategory(value.category, value.percent),
  ].join(""));
}

function line(value: ZatcaLine): string {
  return el("cac:InvoiceLine", [
    text("cbc:ID", value.id),
    text("cbc:InvoicedQuantity", value.quantity, { unitCode: value.unitCode }),
    amount("cbc:LineExtensionAmount", value.lineNet),
    el("cac:TaxTotal", amount("cbc:TaxAmount", value.vatAmount) + amount("cbc:RoundingAmount", value.lineWithVat)),
    el("cac:Item", text("cbc:Name", value.name) + el("cac:ClassifiedTaxCategory", [
      text("cbc:ID", value.category),
      text("cbc:Percent", value.percent),
      el("cac:TaxScheme", text("cbc:ID", "VAT")),
    ].join(""))),
    el("cac:Price", amount("cbc:PriceAmount", value.unitPrice) + (value.priceAllowance
      ? el("cac:AllowanceCharge", [
          text("cbc:ChargeIndicator", value.priceAllowance.isCharge ? "true" : "false"),
          text("cbc:AllowanceChargeReason", value.priceAllowance.reason),
          amount("cbc:Amount", value.priceAllowance.amount),
        ].join(""))
      : "")),
  ].join(""));
}

/** `<cac:AdditionalDocumentReference>` carrying a base64 attachment (PIH, QR). */
function attachmentReference(id: string, base64: string): string {
  return el("cac:AdditionalDocumentReference", text("cbc:ID", id) + el(
    "cac:Attachment",
    text("cbc:EmbeddedDocumentBinaryObject", base64, { mimeCode: "text/plain" }),
  ));
}

const ROOT_OPEN =
  `<Invoice xmlns="${UBL_NS.invoice}" xmlns:cac="${UBL_NS.cac}" xmlns:cbc="${UBL_NS.cbc}" xmlns:ext="${UBL_NS.ext}">`;

/** Marks where the QR reference and `cac:Signature` go: straight after the PIH
 *  reference, as in the official sample. */
const PIH_CLOSE = "</cac:AdditionalDocumentReference>";

function assertNote(data: ZatcaInvoiceData): void {
  if (data.documentType === "invoice") return;
  if (!data.billingReference) {
    throw new Error("zatca ubl: a credit or debit note must reference the invoice it corrects (BR-KSA-56)");
  }
  if (!data.noteReason) {
    throw new Error("zatca ubl: a credit or debit note must state the reason it was issued (BR-KSA-17)");
  }
}

/** The hashed body — see the module comment. */
export function buildInvoiceBody(data: ZatcaInvoiceData): string {
  assertNote(data);
  if (!Number.isSafeInteger(data.icv) || data.icv < 1) throw new Error(`zatca ubl: invalid invoice counter ${data.icv}`);
  if (data.lines.length === 0) throw new Error("zatca ubl: an invoice needs at least one line");
  const isNote = data.documentType !== "invoice";
  return ROOT_OPEN + [
    text("cbc:ProfileID", "reporting:1.0"),
    text("cbc:ID", data.invoiceNumber),
    text("cbc:UUID", data.uuid),
    text("cbc:IssueDate", data.issueDate),
    text("cbc:IssueTime", data.issueTime),
    text("cbc:InvoiceTypeCode", TYPE_CODES[data.documentType], { name: `${SUBTYPES[data.profile]}00000` }),
    data.note ? text("cbc:Note", data.note.text, data.note.languageId ? { languageID: data.note.languageId } : {}) : "",
    text("cbc:DocumentCurrencyCode", ZATCA_CURRENCY),
    text("cbc:TaxCurrencyCode", ZATCA_CURRENCY),
    isNote
      ? el("cac:BillingReference", el("cac:InvoiceDocumentReference", text("cbc:ID", data.billingReference!)))
      : "",
    el("cac:AdditionalDocumentReference", text("cbc:ID", "ICV") + text("cbc:UUID", String(data.icv))),
    attachmentReference("PIH", data.previousInvoiceHash),
    party("cac:AccountingSupplierParty", data.seller),
    party("cac:AccountingCustomerParty", data.buyer),
    data.deliveryDate ? el("cac:Delivery", text("cbc:ActualDeliveryDate", data.deliveryDate)) : "",
    el("cac:PaymentMeans", text("cbc:PaymentMeansCode", data.paymentMeansCode) +
      (isNote ? text("cbc:InstructionNote", data.noteReason!) : "")),
    ...(data.allowances ?? []).map(allowance),
    el("cac:TaxTotal", amount("cbc:TaxAmount", data.vatTotal)),
    el("cac:TaxTotal", amount("cbc:TaxAmount", data.vatTotal) + data.taxSubtotals.map(taxSubtotal).join("")),
    el("cac:LegalMonetaryTotal", [
      amount("cbc:LineExtensionAmount", data.totals.lineExtension),
      amount("cbc:TaxExclusiveAmount", data.totals.taxExclusive),
      amount("cbc:TaxInclusiveAmount", data.totals.taxInclusive),
      data.totals.allowanceTotal !== undefined ? amount("cbc:AllowanceTotalAmount", data.totals.allowanceTotal) : "",
      data.totals.prepaid !== undefined ? amount("cbc:PrepaidAmount", data.totals.prepaid) : "",
      data.totals.payableRounding !== undefined ? amount("cbc:PayableRoundingAmount", data.totals.payableRounding) : "",
      amount("cbc:PayableAmount", data.totals.payable),
    ].join("")),
    ...data.lines.map(line),
  ].join("") + "</Invoice>";
}

const SIGNATURE_MARKER =
  "<cac:Signature><cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>" +
  "<cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod></cac:Signature>";

/**
 * Splices the three hash-excluded elements into a body from `buildInvoiceBody`.
 *
 * They go in with NO surrounding whitespace, so removing them again — which is
 * how ZATCA derives the hash — yields the body byte for byte.
 */
export function assembleInvoice(body: string, parts: { ublExtensions: string; qr: string }): string {
  if (!body.startsWith(ROOT_OPEN)) throw new Error("zatca ubl: not a body produced by buildInvoiceBody");
  // The first two references are ICV then PIH; the PIH one is the second close tag.
  const icvClose = body.indexOf(PIH_CLOSE);
  const pihClose = body.indexOf(PIH_CLOSE, icvClose + PIH_CLOSE.length);
  if (icvClose < 0 || pihClose < 0) throw new Error("zatca ubl: body has no ICV/PIH references");
  const splitAt = pihClose + PIH_CLOSE.length;
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    ROOT_OPEN + parts.ublExtensions +
    body.slice(ROOT_OPEN.length, splitAt) +
    attachmentReference("QR", parts.qr) + SIGNATURE_MARKER +
    body.slice(splitAt);
}
