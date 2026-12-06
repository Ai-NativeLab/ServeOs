import { describe, it, expect } from "vitest";
import { buildInvoiceBody } from "./ubl";
import { canonicalize, parseXml, type XmlElement } from "./xml";
import { hashableCanonicalForm } from "./hash";
import { officialSample } from "./test-support/official-samples";
import { OFFICIAL_SIMPLIFIED } from "./test-support/official-invoice-data";

/** Elements the official sample carries that the builder deliberately does not
 *  emit — all optional, all zero-valued or free text in the sample. */
const NOT_EMITTED = new Set(["cbc:Note", "cac:AllowanceCharge", "cbc:AllowanceTotalAmount", "cbc:PrepaidAmount"]);

/** Drops indentation and the not-emitted elements so two documents can be
 *  compared on names, order, attributes and values alone. */
function comparable(element: XmlElement): XmlElement {
  return {
    ...element,
    children: element.children
      .filter((child) => (child.kind === "text" ? child.value.trim() !== "" : !NOT_EMITTED.has(child.name)))
      .map((child) => (child.kind === "text" ? child : comparable(child))),
  };
}

describe("buildInvoiceBody", () => {
  it("reproduces ZATCA's official simplified invoice element for element", () => {
    const official = hashableCanonicalForm(officialSample("reporting-request-simplified-invoice.xml"));
    expect(buildInvoiceBody(OFFICIAL_SIMPLIFIED)).toBe(canonicalize(comparable(parseXml(official))));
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
