import { describe, it, expect } from "vitest";
import { buildInvoiceBody } from "./ubl";
import { canonicalize, parseXml } from "./xml";
import { hashableCanonicalForm } from "./hash";
import { officialSample } from "./test-support/official-samples";
import { OFFICIAL_CREDIT_NOTE, OFFICIAL_SIMPLIFIED } from "./test-support/official-invoice-data";

/**
 * The official document's HASHED BYTES with one change: the indentation between
 * tags removed. Nothing is parsed, dropped or reordered — every element,
 * attribute and value the sample carries must come out of the builder.
 */
function officialBody(file: string): string {
  return hashableCanonicalForm(officialSample(file)).replace(/>\s+</g, "><");
}

describe("buildInvoiceBody", () => {
  it("reproduces ZATCA's official simplified invoice byte for byte (indentation aside)", () => {
    expect(buildInvoiceBody(OFFICIAL_SIMPLIFIED)).toBe(officialBody("reporting-request-simplified-invoice.xml"));
  });

  it("reproduces ZATCA's official credit note byte for byte (indentation aside)", () => {
    expect(buildInvoiceBody(OFFICIAL_CREDIT_NOTE)).toBe(officialBody("clearance-response-202-cleared-with-warnings.xml"));
  });

  it("states a rounding amount between the total with VAT and the amount payable", () => {
    const body = buildInvoiceBody({
      ...OFFICIAL_SIMPLIFIED,
      totals: { lineExtension: "201.00", taxExclusive: "201.00", taxInclusive: "231.15", payableRounding: "-0.01", payable: "231.14" },
    });
    expect(body).toContain(
      '<cbc:TaxInclusiveAmount currencyID="SAR">231.15</cbc:TaxInclusiveAmount>' +
        '<cbc:PayableRoundingAmount currencyID="SAR">-0.01</cbc:PayableRoundingAmount>' +
        '<cbc:PayableAmount currencyID="SAR">231.14</cbc:PayableAmount>',
    );
  });

  it("emits a body that is already in canonical form", () => {
    const body = buildInvoiceBody(OFFICIAL_SIMPLIFIED);
    expect(canonicalize(parseXml(body))).toBe(body);
  });

  it("marks a standard invoice with subtype 01", () => {
    expect(buildInvoiceBody({ ...OFFICIAL_SIMPLIFIED, profile: "standard", deliveryDate: "2025-06-02" }))
      .toContain('<cbc:InvoiceTypeCode name="0100000">388</cbc:InvoiceTypeCode>');
  });

  it("builds a simplified credit note that references its invoice and states a reason", () => {
    const body = buildInvoiceBody({
      ...OFFICIAL_SIMPLIFIED, documentType: "credit_note", billingReference: "SME00010", noteReason: "Returned goods",
    });
    expect(body).toContain('<cbc:InvoiceTypeCode name="0200000">381</cbc:InvoiceTypeCode>');
    expect(body).toContain(
      "<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>SME00010</cbc:ID></cac:InvoiceDocumentReference></cac:BillingReference>" +
        "<cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID>",
    );
    expect(body).toContain(
      "<cac:PaymentMeans><cbc:PaymentMeansCode>10</cbc:PaymentMeansCode><cbc:InstructionNote>Returned goods</cbc:InstructionNote></cac:PaymentMeans>",
    );
  });

  it("uses type code 383 for a debit note", () => {
    expect(buildInvoiceBody({
      ...OFFICIAL_SIMPLIFIED, documentType: "debit_note", billingReference: "SME00010", noteReason: "Price correction",
    })).toContain('<cbc:InvoiceTypeCode name="0200000">383</cbc:InvoiceTypeCode>');
  });

  it("refuses a credit or debit note without a billing reference or a reason", () => {
    expect(() => buildInvoiceBody({ ...OFFICIAL_SIMPLIFIED, documentType: "credit_note", noteReason: "x" }))
      .toThrow(/BR-KSA-56/);
    expect(() => buildInvoiceBody({ ...OFFICIAL_SIMPLIFIED, documentType: "credit_note", billingReference: "1" }))
      .toThrow(/BR-KSA-17/);
  });

  it("emits an empty customer party for a walk-in sale", () => {
    const { buyer: _buyer, ...walkIn } = OFFICIAL_SIMPLIFIED;
    expect(buildInvoiceBody(walkIn)).toContain("<cac:AccountingCustomerParty></cac:AccountingCustomerParty>");
  });

  it("escapes markup characters in free text", () => {
    const body = buildInvoiceBody({
      ...OFFICIAL_SIMPLIFIED,
      lines: [{ ...OFFICIAL_SIMPLIFIED.lines[0], name: "Fish & Chips <large>" }, OFFICIAL_SIMPLIFIED.lines[1]],
    });
    expect(body).toContain("<cbc:Name>Fish &amp; Chips &lt;large&gt;</cbc:Name>");
    expect(canonicalize(parseXml(body))).toBe(body);
  });
});
