/**
 * The ZATCA QR payload: base64 of concatenated Tag-Length-Value records
 * (Security Features §4; Technical Guidelines §6).
 *
 * THE VALUE ENCODINGS BELOW ARE THE OFFICIAL SAMPLES', NOT THE STANDARD'S PROSE.
 * Security Features §4.1 describes tag 6 as the 32 hash bytes. Every signed
 * example ZATCA publishes in its OpenAPI documents instead carries tag 6 as the
 * 44-character BASE64 TEXT of the hash, and tag 7 as the base64 text of the DER
 * signature; tags 8 and 9 are raw DER. `qr.test.ts` re-encodes all five
 * official QRs byte for byte, which is the evidence for this table (design spec
 * §6 and UNVERIFIED ledger U8).
 */
export type ZatcaQrFields = {
  /** Tag 1 — seller name, as `cac:PartyLegalEntity/cbc:RegistrationName`. */
  sellerName: string;
  /** Tag 2 — seller VAT registration number. */
  vatNumber: string;
  /** Tag 3 — `IssueDate` + "T" + `IssueTime`, exactly as written in the XML. */
  timestamp: string;
  /** Tag 4 — invoice total with VAT, as written in the XML. */
  totalWithVat: string;
  /** Tag 5 — VAT total (BT-110), as written in the XML. */
  vatTotal: string;
  /** Tag 6 — base64 invoice hash. */
  invoiceHash?: string;
  /** Tag 7 — base64 DER ECDSA signature (the document's `ds:SignatureValue`). */
  signature?: string;
  /** Tag 8 — DER SubjectPublicKeyInfo of the stamp key. */
  publicKey?: Buffer;
  /** Tag 9 — DER signature of the stamp certificate by ZATCA's CA. Simplified
   *  documents and their notes only. */
  certificateSignature?: Buffer;
};

export class QrEncodingError extends Error {
  constructor(message: string) {
    super(`zatca qr: ${message}`);
    this.name = "QrEncodingError";
  }
}

/** "encoded in Base64 format with up to 700 characters" — Security Features §4.1. */
export const QR_MAX_BASE64_LENGTH = 700;

function record(tag: number, value: Buffer): Buffer {
  // The length is ONE byte, so 255 is a hard ceiling per field. Only the seller
  // name is free-length; an over-long one must fail here rather than wrap.
  if (value.length > 255) {
    throw new QrEncodingError(`tag ${tag} is ${value.length} bytes; a TLV length is one byte (max 255)`);
  }
  return Buffer.concat([Buffer.from([tag, value.length]), value]);
}

export function encodeQr(fields: ZatcaQrFields): string {
  const records = [
    record(1, Buffer.from(fields.sellerName, "utf8")),
    record(2, Buffer.from(fields.vatNumber, "utf8")),
    record(3, Buffer.from(fields.timestamp, "utf8")),
    record(4, Buffer.from(fields.totalWithVat, "utf8")),
    record(5, Buffer.from(fields.vatTotal, "utf8")),
  ];
  if (fields.invoiceHash !== undefined) records.push(record(6, Buffer.from(fields.invoiceHash, "utf8")));
  if (fields.signature !== undefined) records.push(record(7, Buffer.from(fields.signature, "utf8")));
  if (fields.publicKey !== undefined) records.push(record(8, fields.publicKey));
  if (fields.certificateSignature !== undefined) records.push(record(9, fields.certificateSignature));
  const encoded = Buffer.concat(records).toString("base64");
  if (encoded.length > QR_MAX_BASE64_LENGTH) {
    throw new QrEncodingError(`payload is ${encoded.length} base64 characters; the limit is ${QR_MAX_BASE64_LENGTH}`);
  }
  return encoded;
}

export function decodeQr(base64: string): ZatcaQrFields {
  const bytes = Buffer.from(base64, "base64");
  const values = new Map<number, Buffer>();
  for (let offset = 0; offset < bytes.length; ) {
    if (offset + 2 > bytes.length) throw new QrEncodingError("truncated TLV header");
    const tag = bytes[offset];
    const length = bytes[offset + 1];
    const end = offset + 2 + length;
    if (end > bytes.length) throw new QrEncodingError(`tag ${tag} runs past the end of the payload`);
    values.set(tag, bytes.subarray(offset + 2, end));
    offset = end;
  }
  const text = (tag: number): string => {
    const value = values.get(tag);
    if (!value) throw new QrEncodingError(`mandatory tag ${tag} is missing`);
    return value.toString("utf8");
  };
  return {
    sellerName: text(1),
    vatNumber: text(2),
    timestamp: text(3),
    totalWithVat: text(4),
    vatTotal: text(5),
    ...(values.has(6) ? { invoiceHash: text(6) } : {}),
    ...(values.has(7) ? { signature: text(7) } : {}),
    ...(values.has(8) ? { publicKey: Buffer.from(values.get(8)!) } : {}),
    ...(values.has(9) ? { certificateSignature: Buffer.from(values.get(9)!) } : {}),
  };
}
