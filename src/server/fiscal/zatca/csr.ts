import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";

/**
 * The PKCS#10 certificate signing request an EGS unit sends ZATCA to obtain its
 * CSID (Technical Guidelines §3.3.3; Security Features §2.2.2, Table 1).
 *
 * THE LAYOUT IS THE OFFICIAL SAMPLE'S, BYTE FOR BYTE. `csr.test.ts` feeds
 * `buildCertificationRequestInfo` the fields and public key of the CSR ZATCA
 * publishes as the compliance-CSID API's example and requires the identical DER
 * back — so the subject order (C, OU, O, CN), the string types (PrintableString
 * for the country, UTF8String elsewhere), the template-name extension and the
 * `directoryName` subject-alternative-name (surname = EGS serial, userId = VAT
 * number, title = invoice types, registeredAddress = location,
 * businessCategory = industry) are evidence, not recollection.
 *
 * Written with a 40-line DER encoder rather than a library: `pkijs` (already a
 * dependency, for ETA's e-seal) builds requests through WebCrypto, which has no
 * secp256k1, and the structure is small and fixed.
 */
export type CsrFields = {
  /** Subject CN — the owner's name or asset tag for the unit. */
  commonName: string;
  /** Subject OU — the branch name (a 10-digit TIN for a VAT-group member). */
  organizationUnit: string;
  /** Subject O — the taxpayer's name. */
  organizationName: string;
  /** Subject C — ISO 3166-1 alpha-2. */
  country: string;
  /** `1-<provider>|2-<model>|3-<serial>`. */
  egsSerial: string;
  /** 15 digits, first and last 3. */
  vatNumber: string;
  /** Functionality map "TSCZ": `0100` simplified only, `1100` standard + simplified. */
  invoiceTypes: string;
  /** Where the unit is, e.g. the branch's short national address. */
  location: string;
  /** The industry it invoices for. */
  industry: string;
  /**
   * Certificate template name. `ZATCA-Code-Signing` is what the official sample
   * carries; other values per environment are quoted by third parties and are
   * UNVERIFIED (design spec §14 U5), which is why this is a parameter.
   */
  templateName: string;
};

const OID = {
  countryName: "2.5.4.6",
  organizationalUnitName: "2.5.4.11",
  organizationName: "2.5.4.10",
  commonName: "2.5.4.3",
  surname: "2.5.4.4",
  userId: "0.9.2342.19200300.100.1.1",
  title: "2.5.4.12",
  registeredAddress: "2.5.4.26",
  businessCategory: "2.5.4.15",
  extensionRequest: "1.2.840.113549.1.9.14",
  certificateTemplateName: "1.3.6.1.4.1.311.20.2",
  subjectAltName: "2.5.29.17",
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
} as const;

const TAG = {
  integer: 0x02, bitString: 0x03, octetString: 0x04, oid: 0x06, utf8String: 0x0c, printableString: 0x13,
  sequence: 0x30, set: 0x31, context0: 0xa0, context4: 0xa4,
} as const;

function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const size = content.length;
  const length = size < 0x80
    ? Buffer.from([size])
    : size < 0x100 ? Buffer.from([0x81, size]) : Buffer.from([0x82, size >> 8, size & 0xff]);
  if (size > 0xffff) throw new Error("zatca csr: DER element too long");
  return Buffer.concat([Buffer.from([tag]), length, content]);
}

function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = Math.floor(arc / 128); value > 0; value = Math.floor(value / 128)) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(TAG.oid, Buffer.from(bytes));
}

const utf8 = (value: string) => der(TAG.utf8String, Buffer.from(value, "utf8"));
const rdn = (type: string, value: Buffer) => der(TAG.set, der(TAG.sequence, oid(type), value));

function required(value: string, what: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`zatca csr: ${what} is required`);
  return trimmed;
}

function validate(fields: CsrFields): CsrFields {
  if (!/^[A-Z]{2}$/.test(fields.country)) throw new Error("zatca csr: country must be a two-letter ISO code");
  if (!/^3\d{13}3$/.test(fields.vatNumber)) {
    throw new Error("zatca csr: the VAT number must be 15 digits, beginning and ending with 3");
  }
  if (!/^[01]{4}$/.test(fields.invoiceTypes)) throw new Error("zatca csr: invoice types must be four 0/1 digits (TSCZ)");
  if (!/^1-[^|]+\|2-[^|]+\|3-[^|]+$/.test(fields.egsSerial)) {
    throw new Error("zatca csr: the EGS serial number must have the form 1-...|2-...|3-...");
  }
  return {
    ...fields,
    commonName: required(fields.commonName, "the common name"),
    organizationUnit: required(fields.organizationUnit, "the organization unit"),
    organizationName: required(fields.organizationName, "the organization name"),
    location: required(fields.location, "the location"),
    industry: required(fields.industry, "the industry"),
    templateName: required(fields.templateName, "the certificate template name"),
  };
}

/** `1-<provider>|2-<model>|3-<serial>` — the three parts may not contain `|`. */
export function egsSerialNumber(parts: { provider: string; model: string; serial: string }): string {
  for (const [name, value] of Object.entries(parts)) {
    if (!value.trim() || value.includes("|")) throw new Error(`zatca csr: EGS serial ${name} must be non-empty and contain no "|"`);
  }
  return `1-${parts.provider.trim()}|2-${parts.model.trim()}|3-${parts.serial.trim()}`;
}

/**
 * `CertificationRequestInfo` — everything in the request except the signature.
 * `publicKeyDer` is the unit's DER SubjectPublicKeyInfo.
 */
export function buildCertificationRequestInfo(input: CsrFields, publicKeyDer: Buffer): Buffer {
  const fields = validate(input);
  const subject = der(
    TAG.sequence,
    rdn(OID.countryName, der(TAG.printableString, Buffer.from(fields.country, "ascii"))),
    rdn(OID.organizationalUnitName, utf8(fields.organizationUnit)),
    rdn(OID.organizationName, utf8(fields.organizationName)),
    rdn(OID.commonName, utf8(fields.commonName)),
  );
  const directoryName = der(
    TAG.sequence,
    rdn(OID.surname, utf8(fields.egsSerial)),
    rdn(OID.userId, utf8(fields.vatNumber)),
    rdn(OID.title, utf8(fields.invoiceTypes)),
    rdn(OID.registeredAddress, utf8(fields.location)),
    rdn(OID.businessCategory, utf8(fields.industry)),
  );
  const extensions = der(
    TAG.sequence,
    der(TAG.sequence, oid(OID.certificateTemplateName), der(TAG.octetString, utf8(fields.templateName))),
    der(TAG.sequence, oid(OID.subjectAltName), der(TAG.octetString, der(TAG.sequence, der(TAG.context4, directoryName)))),
  );
  const attributes = der(TAG.context0, der(TAG.sequence, oid(OID.extensionRequest), der(TAG.set, extensions)));
  return der(TAG.sequence, der(TAG.integer, Buffer.from([0])), subject, publicKeyDer, attributes);
}

/** The complete, signed request as PEM — what is base64-encoded into the
 *  compliance-CSID call's `csr`. */
export function buildCsr(fields: CsrFields, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyDetails?.namedCurve !== "secp256k1") throw new Error("zatca csr: the unit key must be on secp256k1");
  const info = buildCertificationRequestInfo(fields, createPublicKey(key).export({ type: "spki", format: "der" }));
  const signature = sign("sha256", info, { key, dsaEncoding: "der" });
  const request = der(
    TAG.sequence, info, der(TAG.sequence, oid(OID.ecdsaWithSha256)), der(TAG.bitString, Buffer.from([0]), signature),
  );
  const lines = request.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE REQUEST-----\n${lines.join("\n")}\n-----END CERTIFICATE REQUEST-----\n`;
}

/** A fresh secp256k1 key pair for an EGS unit (Technical Guidelines §5.2). The
 *  private key must be sealed (`./secrets`) before it is stored. */
export function generateEgsKeyPair(): { privateKeyPem: string } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  return { privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
