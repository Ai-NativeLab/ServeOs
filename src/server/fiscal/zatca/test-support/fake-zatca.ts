import { createPublicKey } from "node:crypto";
import type { ZatcaApiResponse, ZatcaCredentials, ZatcaOnboardingTransport, ZatcaSubmitRequest } from "../transport";
import { invoiceHash } from "../hash";
import { readCertificate, verifyInvoiceSignature } from "../sign";
import { testCertificateFor } from "./test-signer";

/** Reads one DER element header at `offset`. */
function element(der: Buffer, offset: number): { start: number; end: number } {
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | der[start + i];
    start += count;
  }
  return { start, end: start + length };
}

/** The SubjectPublicKeyInfo inside a PEM CSR: request -> info -> (version, subject, SPKI). */
function publicKeyOfCsr(csrPem: string): Buffer {
  const der = Buffer.from(csrPem.replace(/-----[A-Z ]+-----|\s+/g, ""), "base64");
  const info = element(der, element(der, 0).start);
  const version = element(der, info.start);
  const subject = element(der, version.end);
  const spki = element(der, subject.end);
  const bytes = der.subarray(subject.end, spki.end);
  createPublicKey({ key: bytes, format: "der", type: "spki" }); // throws if this is not a key
  return bytes;
}

const token = (certificateBase64: string) => Buffer.from(certificateBase64, "utf8").toString("base64");

export type FakeZatcaCall =
  | { api: "compliance"; otp: string; csrPem: string }
  | { api: "compliance-invoice"; credentials: ZatcaCredentials; request: ZatcaSubmitRequest; xml: string }
  | { api: "production"; credentials: ZatcaCredentials; complianceRequestId: string }
  | { api: "renewal"; credentials: ZatcaCredentials; otp: string; csrPem: string };

/**
 * A stand-in for ZATCA's onboarding APIs that behaves like the documented ones
 * as far as the developer-portal OpenAPI files describe them: it issues a real
 * certificate for the key in the CSR it is sent, checks each compliance
 * document's hash and signature against the certificate it issued, and answers
 * with the documented bodies and status codes.
 *
 * `behaviour` lets a test make one step fail the documented way.
 */
export function fakeZatcaOnboarding(behaviour: {
  validOtp?: string;
  /** Reject the Nth compliance document (1-based) with a KSA rule violation. */
  failComplianceDocument?: number;
  /** Answer a renewal with 428 NOT_COMPLIANT (a compliance certificate) instead of a production one. */
  renewalNeedsCompliance?: boolean;
} = {}) {
  const validOtp = behaviour.validOtp ?? "123345";
  const calls: FakeZatcaCall[] = [];
  const issuedTo = new Map<string, string>(); // token -> certificate (base64 DER)
  let complianceDocuments = 0;
  let requestId = 1234567890123;

  const issue = (csrPem: string, label: string) => {
    const certificate = testCertificateFor(publicKeyOfCsr(csrPem), label);
    const binarySecurityToken = token(certificate);
    issuedTo.set(binarySecurityToken, certificate);
    return { requestID: requestId++, dispositionMessage: "ISSUED", binarySecurityToken, secret: `secret-for-${label}-${requestId}` };
  };
  const decodeCsr = (csrBase64: string) => Buffer.from(csrBase64, "base64").toString("utf8");
  const unauthorized: ZatcaApiResponse = { status: 401, body: { status: 401, error: "Unauthorized", message: "" } };

  const transport: ZatcaOnboardingTransport = {
    async requestComplianceCsid(_base, input) {
      const csrPem = decodeCsr(input.csrBase64);
      calls.push({ api: "compliance", otp: input.otp, csrPem });
      if (input.otp !== validOtp) {
        return { status: 400, body: { errors: [{ code: "Invalid-OTP", message: "The provided OTP is invalid" }] } };
      }
      return { status: 200, body: issue(csrPem, "COMPLIANCE") };
    },

    async checkComplianceInvoice(_base, credentials, request) {
      const xml = Buffer.from(request.invoice, "base64").toString("utf8");
      calls.push({ api: "compliance-invoice", credentials, request, xml });
      const certificate = issuedTo.get(credentials.binarySecurityToken);
      if (!certificate) return unauthorized;
      complianceDocuments++;
      const signature = /<ds:SignatureValue>([^<]+)</.exec(xml)?.[1] ?? "";
      const sound = invoiceHash(xml) === request.invoiceHash &&
        xml.includes(`<ds:X509Certificate>${certificate}</ds:X509Certificate>`) &&
        verifyInvoiceSignature(Buffer.from(request.invoiceHash, "base64"), signature, readCertificate(certificate).publicKey);
      if (!sound || complianceDocuments === behaviour.failComplianceDocument) {
        return {
          status: 400,
          body: {
            validationResults: {
              infoMessages: [], warningMessages: [],
              errorMessages: [{ type: "ERROR", code: "BR-KSA-37", category: "KSA", message: "The seller address building number must contain 4 digits.", status: "ERROR" }],
              status: "ERROR",
            },
            reportingStatus: "NOT_REPORTED", clearanceStatus: null,
          },
        };
      }
      return {
        status: 200,
        body: { validationResults: { infoMessages: [], warningMessages: [], errorMessages: [], status: "PASS" }, reportingStatus: "REPORTED", clearanceStatus: null },
      };
    },

    async requestProductionCsid(_base, credentials, input) {
      calls.push({ api: "production", credentials, complianceRequestId: input.complianceRequestId });
      const certificate = issuedTo.get(credentials.binarySecurityToken);
      if (!certificate) return unauthorized;
      const production = testCertificateFor(readCertificate(certificate).publicKeyDer, "PRODUCTION");
      const binarySecurityToken = token(production);
      issuedTo.set(binarySecurityToken, production);
      return { status: 200, body: { requestID: requestId++, dispositionMessage: "ISSUED", binarySecurityToken, secret: `production-secret-${requestId}` } };
    },

    async renewProductionCsid(_base, credentials, input) {
      const csrPem = decodeCsr(input.csrBase64);
      calls.push({ api: "renewal", credentials, otp: input.otp, csrPem });
      if (!issuedTo.has(credentials.binarySecurityToken)) return unauthorized;
      if (input.otp !== validOtp) {
        return { status: 400, body: { errors: [{ code: "Invalid-OTP", message: "The provided OTP is invalid" }] } };
      }
      if (behaviour.renewalNeedsCompliance) {
        return { status: 428, body: { ...issue(csrPem, "COMPLIANCE-RENEWAL"), dispositionMessage: "NOT_COMPLIANT" } };
      }
      return { status: 200, body: issue(csrPem, "PRODUCTION-RENEWED") };
    },
  };
  return { transport, calls, certificateFor: (binarySecurityToken: string) => issuedTo.get(binarySecurityToken) };
}
