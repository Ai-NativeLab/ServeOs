import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { buildCertificationRequestInfo, buildCsr, egsSerialNumber, generateEgsKeyPair, type CsrFields } from "./csr";

/** ZATCA's own CSR — the `csr` example of the compliance-CSID API. */
const OFFICIAL_CSR = Buffer.from(
  readFileSync(path.resolve(__dirname, "../../../../docs/references/zatca/api-samples/compliance-csid-request.csr"), "utf8")
    .replace(/-----[A-Z ]+-----|\s+/g, ""),
  "base64",
);
/** DER layout of the sample, read off `openssl asn1parse` (absolute offsets):
 *  the request info is the 448 bytes at 4; its public key the 88 bytes at 130. */
const OFFICIAL_INFO = OFFICIAL_CSR.subarray(4, 4 + 448);
const OFFICIAL_SPKI = OFFICIAL_CSR.subarray(130, 130 + 88);

const OFFICIAL_FIELDS: CsrFields = {
  commonName: "TST-886431145-399999999900003",
  organizationUnit: "Riyadh Branch",
  organizationName: "Maximum Speed Tech Supply LTD",
  country: "SA",
  egsSerial: "1-TST|2-TST|3-ed22f1d8-e6a2-1118-9b58-d9a8f11e445f",
  vatNumber: "399999999900003",
  invoiceTypes: "1100",
  location: "RRRD2929",
  industry: "Supply activities",
  templateName: "ZATCA-Code-Signing",
};

describe("ZATCA certificate signing request", () => {
  it("reproduces the official sample's request info byte for byte, given the sample's fields and public key", () => {
    expect(buildCertificationRequestInfo(OFFICIAL_FIELDS, OFFICIAL_SPKI).equals(OFFICIAL_INFO)).toBe(true);
  });

  it("signs the request info with the unit's key (proof of possession)", () => {
    const keys = generateEgsKeyPair();
    const pem = buildCsr(OFFICIAL_FIELDS, keys.privateKeyPem);
    expect(pem.startsWith("-----BEGIN CERTIFICATE REQUEST-----\n")).toBe(true);
    const der = Buffer.from(pem.replace(/-----[A-Z ]+-----|\s+/g, ""), "base64");
    const spki = createPublicKey(keys.privateKeyPem).export({ type: "spki", format: "der" });
    const info = buildCertificationRequestInfo(OFFICIAL_FIELDS, spki);
    expect(der.includes(info)).toBe(true);
    // CertificationRequest ::= SEQUENCE { info, algorithm, signature BIT STRING } — the signature is the tail.
    const signatureAt = der.lastIndexOf(Buffer.from([0x03]), der.length - 60);
    const signature = der.subarray(signatureAt + 3);
    expect(verify("sha256", info, { key: createPublicKey(keys.privateKeyPem), dsaEncoding: "der" }, signature)).toBe(true);
  });

  it("generates a secp256k1 key pair", () => {
    expect(createPublicKey(generateEgsKeyPair().privateKeyPem).asymmetricKeyDetails?.namedCurve).toBe("secp256k1");
  });

  it("formats the EGS serial number as 1-provider|2-model|3-serial", () => {
    expect(egsSerialNumber({ provider: "ServeOS", model: "1.4.0", serial: "ed22f1d8" })).toBe("1-ServeOS|2-1.4.0|3-ed22f1d8");
    expect(() => egsSerialNumber({ provider: "Serve|OS", model: "1", serial: "x" })).toThrow(/\|/);
  });

  it.each([
    ["a VAT number that is not 15 digits starting and ending with 3", { vatNumber: "123456789012345" }],
    ["an invoice-type map that is not four 0/1 digits", { invoiceTypes: "11" }],
    ["a country that is not a two-letter code", { country: "KSA" }],
    ["an empty common name", { commonName: " " }],
  ])("refuses %s", (_label, override) => {
    expect(() => buildCertificationRequestInfo({ ...OFFICIAL_FIELDS, ...override }, OFFICIAL_SPKI)).toThrow();
  });
});
