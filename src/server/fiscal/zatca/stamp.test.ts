import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { stampInvoice } from "./stamp";
import { buildInvoiceBody } from "./ubl";
import { invoiceHash } from "./hash";
import { decodeQr } from "./qr";
import { readCertificate, verifyInvoiceSignature } from "./sign";
import { parseXml } from "./xml";
import { testSigner } from "./test-support/test-signer";
import { officialSignatureFacts } from "./test-support/official-samples";
import { OFFICIAL_SIMPLIFIED } from "./test-support/official-invoice-data";

const SIGNING_TIME = "2026-12-06T10:00:00";
const stamp = (data = OFFICIAL_SIMPLIFIED) => stampInvoice(data, { ...testSigner(), signingTime: SIGNING_TIME });

/** Reads the stamped document the way a verifier would, with the regex reader
 *  the official-sample tests use rather than the code under test. */
function factsOf(xml: string) {
  const capture = (pattern: RegExp) => pattern.exec(xml)![1];
  return {
    invoiceDigest: capture(/Id="invoiceSignedData"[\s\S]*?<ds:DigestValue>([^<]+)</),
    signatureValue: capture(/<ds:SignatureValue>([^<]+)</),
    certificate: capture(/<ds:X509Certificate>([^<]+)</),
    qr: capture(/<cbc:ID>QR<\/cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</),
  };
}

describe("stampInvoice", () => {
  it("states a hash that an independent removal-and-canonicalisation of the document reproduces", () => {
    const stamped = stamp();
    expect(invoiceHash(stamped.xml)).toBe(stamped.invoiceHash);
    expect(factsOf(stamped.xml).invoiceDigest).toBe(stamped.invoiceHash);
  });

  it("hashes exactly the body the builder emitted", () => {
    const expected = createHash("sha256").update(buildInvoiceBody(OFFICIAL_SIMPLIFIED), "utf8").digest("base64");
    expect(stamp().invoiceHash).toBe(expected);
  });

  it("carries a signature over the invoice hash that the embedded certificate verifies", () => {
    const stamped = stamp();
    const facts = factsOf(stamped.xml);
    expect(facts.certificate).toBe(testSigner().certificate);
    const hash = Buffer.from(stamped.invoiceHash, "base64");
    expect(verifyInvoiceSignature(hash, facts.signatureValue, readCertificate(facts.certificate).publicKey)).toBe(true);
  });

  it("puts a QR in the document whose nine tags agree with the document", () => {
    const stamped = stamp();
    const facts = factsOf(stamped.xml);
    expect(facts.qr).toBe(stamped.qr);
    const qr = decodeQr(stamped.qr);
    const certificate = readCertificate(testSigner().certificate);
    expect(qr).toEqual({
      sellerName: OFFICIAL_SIMPLIFIED.seller.name,
      vatNumber: "399999999900003",
      timestamp: "2025-06-02T17:41:08",
      totalWithVat: "231.15",
      vatTotal: "30.15",
      invoiceHash: stamped.invoiceHash,
      signature: facts.signatureValue,
      publicKey: certificate.publicKeyDer,
      certificateSignature: certificate.signatureDer,
    });
  });

  it("leaves QR tag 9 off a standard document", () => {
    const stamped = stamp({ ...OFFICIAL_SIMPLIFIED, profile: "standard", deliveryDate: "2025-06-02" });
    expect(decodeQr(stamped.qr).certificateSignature).toBeUndefined();
  });

  it("produces a well-formed document that starts with the stamp, as the official sample does", () => {
    const stamped = stamp();
    const root = parseXml(stamped.xml);
    const firstElement = root.children.find((child) => child.kind === "element");
    expect(firstElement && firstElement.kind === "element" && firstElement.name).toBe("ext:UBLExtensions");
    const official = officialSignatureFacts("reporting-request-simplified-invoice.xml").xml;
    const order = (xml: string) => ["<ext:UBLExtensions", "<cbc:ID>ICV<", "<cbc:ID>PIH<", "<cbc:ID>QR<", "<cac:Signature>", "<cac:AccountingSupplierParty>"]
      .map((marker) => xml.indexOf(marker));
    expect(order(stamped.xml).every((at, index, all) => at > (all[index - 1] ?? -1))).toBe(true);
    expect(order(official).every((at, index, all) => at > (all[index - 1] ?? -1))).toBe(true);
  });

  it("changes the hash when any hashed field changes, and not when only the signing time does", () => {
    const base = stamp();
    const other = stamp({ ...OFFICIAL_SIMPLIFIED, icv: 11 });
    expect(other.invoiceHash).not.toBe(base.invoiceHash);
    const later = stampInvoice(OFFICIAL_SIMPLIFIED, { ...testSigner(), signingTime: "2026-12-07T10:00:00" });
    expect(later.invoiceHash).toBe(base.invoiceHash);
  });
});
