import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The signed documents ZATCA embeds as examples in its developer-portal OpenAPI
 * files, kept verbatim in `docs/references/zatca/api-samples/` (see that
 * folder's README for exactly where each came from). They are the only official
 * test vectors this module holds; tests read them from there rather than from a
 * second copy that could drift.
 */
const SAMPLES_DIR = path.resolve(__dirname, "../../../../../docs/references/zatca/api-samples");

export function officialSample(file: string): string {
  return readFileSync(path.join(SAMPLES_DIR, file), "utf8");
}

/** The base64 TLV inside a sample's `QR` additional document reference. */
export function officialQr(file: string): string {
  const match = /<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</.exec(officialSample(file));
  if (!match) throw new Error(`no QR in ${file}`);
  return match[1].trim();
}

export const OFFICIAL_SAMPLE_FILES = [
  "reporting-request-simplified-invoice.xml",
  "clearance-request-standard-invoice.xml",
  "clearance-response-200-cleared.xml",
  "clearance-response-202-cleared-with-warnings.xml",
  "clearance-response-208-previously-submitted.xml",
] as const;

function capture(xml: string, pattern: RegExp, what: string): string {
  const match = pattern.exec(xml);
  if (!match) throw new Error(`official sample has no ${what}`);
  return match[1];
}

/** The signature-related values a sample states about itself, read with plain
 *  regexes so the tests do not depend on the code under test to find them. */
export function officialSignatureFacts(file: string) {
  const xml = officialSample(file);
  const signedProperties = xml.slice(
    xml.indexOf("<xades:SignedProperties"),
    xml.indexOf("</xades:SignedProperties>") + "</xades:SignedProperties>".length,
  );
  const ublExtensions = xml.slice(
    xml.indexOf("<ext:UBLExtensions>"),
    xml.indexOf("</ext:UBLExtensions>") + "</ext:UBLExtensions>".length,
  );
  return {
    xml,
    ublExtensions,
    signedProperties,
    invoiceDigest: capture(xml, /Id="invoiceSignedData"[\s\S]*?<ds:DigestValue>([^<]+)</, "invoice digest"),
    signedPropertiesDigest: capture(xml, /URI="#xadesSignedProperties">[\s\S]*?<ds:DigestValue>([^<]+)</, "signed-properties digest"),
    signatureValue: capture(xml, /<ds:SignatureValue>([^<]+)</, "signature value"),
    certificate: capture(xml, /<ds:X509Certificate>([^<]+)</, "certificate").trim(),
    signingTime: capture(xml, /<xades:SigningTime>([^<]+)</, "signing time"),
    certificateDigest: capture(xml, /<xades:CertDigest>[\s\S]*?<ds:DigestValue>([^<]+)</, "certificate digest"),
    issuerName: capture(xml, /<ds:X509IssuerName>([^<]+)</, "issuer name"),
    serialNumber: capture(xml, /<ds:X509SerialNumber>([^<]+)</, "serial number"),
  };
}
