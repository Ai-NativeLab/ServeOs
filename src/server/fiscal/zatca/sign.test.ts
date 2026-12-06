import { describe, it, expect } from "vitest";
import {
  certificateDigest, readCertificate, renderUblExtensions, signInvoiceHash, signedPropertiesDigest,
  renderSignedProperties, verifyInvoiceSignature,
} from "./sign";
import { decodeQr } from "./qr";
import { OFFICIAL_SAMPLE_FILES, officialQr, officialSignatureFacts } from "./test-support/official-samples";
import { testSigner } from "./test-support/test-signer";

const SIMPLIFIED = "reporting-request-simplified-invoice.xml";

describe("stamp certificate", () => {
  it("reads the issuer name and decimal serial number as the official sample writes them", () => {
    const facts = officialSignatureFacts(SIMPLIFIED);
    const certificate = readCertificate(facts.certificate);
    expect(certificate.issuerName).toBe("CN=PRZEINVOICESCA4-CA, DC=extgazt, DC=gov, DC=local");
    expect(certificate.issuerName).toBe(facts.issuerName);
    expect(certificate.serialNumber).toBe(facts.serialNumber);
  });

  it("exposes the public key and CA signature the official QR carries in tags 8 and 9", () => {
    const certificate = readCertificate(officialSignatureFacts(SIMPLIFIED).certificate);
    const qr = decodeQr(officialQr(SIMPLIFIED));
    expect(certificate.publicKeyDer.equals(qr.publicKey!)).toBe(true);
    expect(certificate.signatureDer.equals(qr.certificateSignature!)).toBe(true);
  });

  it.each(OFFICIAL_SAMPLE_FILES)("reproduces the certificate digest in %s", (file) => {
    const facts = officialSignatureFacts(file);
    expect(certificateDigest(facts.certificate)).toBe(facts.certificateDigest);
  });
});

describe("XAdES signed properties", () => {
  it.each(OFFICIAL_SAMPLE_FILES)("renders the block exactly as %s lays it out", (file) => {
    const facts = officialSignatureFacts(file);
    expect(renderSignedProperties(facts)).toBe(facts.signedProperties);
  });

  it.each(OFFICIAL_SAMPLE_FILES)("reproduces the signed-properties digest in %s", (file) => {
    const facts = officialSignatureFacts(file);
    expect(signedPropertiesDigest(facts)).toBe(facts.signedPropertiesDigest);
  });

  it.each(OFFICIAL_SAMPLE_FILES)("renders the whole UBLExtensions block exactly as %s has it", (file) => {
    const facts = officialSignatureFacts(file);
    expect(renderUblExtensions({
      invoiceHash: facts.invoiceDigest,
      signatureValue: facts.signatureValue,
      certificate: facts.certificate,
      signingTime: facts.signingTime,
    })).toBe(facts.ublExtensions);
  });
});

describe("cryptographic stamp", () => {
  it("verifies the official simplified invoice's signature over its raw invoice hash", () => {
    const facts = officialSignatureFacts(SIMPLIFIED);
    const certificate = readCertificate(facts.certificate);
    const hash = Buffer.from(facts.invoiceDigest, "base64");
    expect(verifyInvoiceSignature(hash, facts.signatureValue, certificate.publicKey)).toBe(true);
  });

  it("rejects the official signature against a different hash", () => {
    const facts = officialSignatureFacts(SIMPLIFIED);
    const certificate = readCertificate(facts.certificate);
    const other = Buffer.alloc(32, 7);
    expect(verifyInvoiceSignature(other, facts.signatureValue, certificate.publicKey)).toBe(false);
  });

  it("produces a signature its own certificate verifies", () => {
    const signer = testSigner();
    const hash = Buffer.alloc(32, 1);
    const signature = signInvoiceHash(hash, signer.privateKeyPem);
    expect(verifyInvoiceSignature(hash, signature, readCertificate(signer.certificate).publicKey)).toBe(true);
  });

  it("refuses to sign anything that is not a 32-byte hash", () => {
    expect(() => signInvoiceHash(Buffer.alloc(31), testSigner().privateKeyPem)).toThrow(/32/);
  });
});
