import { createHash } from "node:crypto";
import { assembleInvoice, buildInvoiceBody, type ZatcaInvoiceData } from "./ubl";
import { encodeQr } from "./qr";
import { readCertificate, renderUblExtensions, signInvoiceHash } from "./sign";

export type StampSigner = {
  /** PEM private key (secp256k1) of the EGS unit. */
  privateKeyPem: string;
  /** The unit's CSID certificate, base64 DER (`binarySecurityToken` decoded once). */
  certificate: string;
  /** `xades:SigningTime` — KSA local date-time, no zone suffix. The EGS clock
   *  (Security Features §2.2.1 #13). Not part of the invoice hash. */
  signingTime: string;
};

export type StampedInvoice = {
  /** The complete signed UBL document — what is submitted, base64-encoded, as
   *  `invoice`, and what must be stored verbatim. */
  xml: string;
  /** base64 invoice hash — the request's `invoiceHash`, QR tag 6, and the NEXT
   *  document's previous-invoice hash. */
  invoiceHash: string;
  /** base64 TLV — what the printed QR image encodes. */
  qr: string;
};

/**
 * Builds, hashes, signs and QR-stamps one document. Pure: no clock, no random
 * source, no I/O — the caller supplies the UUID, counter, previous hash and
 * signing time.
 *
 * ORDER OF OPERATIONS, each feeding the next (Technical Guidelines §5.2):
 *   1. body      — the invoice without its three hash-excluded elements
 *   2. hash      — SHA-256 of the body's canonical bytes (it already IS canonical)
 *   3. signature — ECDSA over the 32 raw hash bytes
 *   4. stamp     — `ext:UBLExtensions` carrying hash, signature, certificate
 *   5. QR        — tags 1–8, plus tag 9 on simplified documents
 *   6. assemble  — splice 4 and 5 into 1 without changing a byte of it
 *
 * `stamp.test.ts` re-derives the hash from the assembled document through the
 * same reader that reproduces ZATCA's official digests, so steps 2 and 6 cannot
 * drift apart unnoticed.
 */
export function stampInvoice(data: ZatcaInvoiceData, signer: StampSigner): StampedInvoice {
  const body = buildInvoiceBody(data);
  const hashBytes = createHash("sha256").update(body, "utf8").digest();
  const invoiceHash = hashBytes.toString("base64");
  const signatureValue = signInvoiceHash(hashBytes, signer.privateKeyPem);
  const certificate = readCertificate(signer.certificate);
  const ublExtensions = renderUblExtensions({
    invoiceHash, signatureValue, certificate: certificate.base64, signingTime: signer.signingTime,
  });
  const qr = encodeQr({
    sellerName: data.seller.name ?? "",
    vatNumber: data.seller.vatNumber ?? "",
    timestamp: `${data.issueDate}T${data.issueTime}`,
    totalWithVat: data.totals.taxInclusive,
    vatTotal: data.vatTotal,
    invoiceHash,
    signature: signatureValue,
    publicKey: certificate.publicKeyDer,
    // Tag 9 is "for Simplified Tax Invoices and their associated notes" only
    // (Security Features §4, Table 3); the official standard samples omit it.
    ...(data.profile === "simplified" ? { certificateSignature: certificate.signatureDer } : {}),
  });
  return { xml: assembleInvoice(body, { ublExtensions, qr }), invoiceHash, qr };
}
