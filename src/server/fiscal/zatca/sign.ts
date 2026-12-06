import { createHash, createPrivateKey, sign, verify, X509Certificate, type KeyObject } from "node:crypto";

/**
 * ZATCA's cryptographic stamp: the ECDSA signature, the XAdES signed
 * properties, and the `ext:UBLExtensions` block that carries them.
 *
 * EVERY RULE HERE IS PINNED TO AN OFFICIAL SAMPLE, because ZATCA's profile is
 * not textbook XAdES and its written guidance does not reproduce its own
 * examples (design spec §2, §5.3):
 *
 *   - The signature is ECDSA-SHA256 over the raw 32-byte INVOICE HASH — not over
 *     canonical `ds:SignedInfo`. Verified on the official simplified invoice.
 *   - The certificate digest hashes the BASE64 TEXT of the certificate and
 *     base64-encodes the HEX string of that hash. Reproduced on all 5 samples.
 *   - The signed-properties digest is taken over a specific TEXT rendering of
 *     the block — this indentation, `xmlns:xades` on the root, `xmlns:ds` on each
 *     `ds:` child — again base64-of-hex. It is whitespace-sensitive and is NOT a
 *     canonical form. Reproduced on all 5 samples.
 *
 * So the two templates below are the samples' bytes with holes in them, and
 * `sign.test.ts` asserts they render back to the samples exactly. DO NOT
 * reformat them: re-indenting the signed-properties template changes a digest
 * ZATCA checks.
 */

export type StampCertificate = {
  /** The certificate as ZATCA hands it over and as `ds:X509Certificate` carries
   *  it: base64 DER, no PEM armour. */
  base64: string;
  /** `ds:X509IssuerName`, most-specific RDN first, ", "-separated. */
  issuerName: string;
  /** `ds:X509SerialNumber` — decimal. */
  serialNumber: string;
  /** DER SubjectPublicKeyInfo — QR tag 8. */
  publicKeyDer: Buffer;
  /** DER signature the issuing CA put on this certificate — QR tag 9. */
  signatureDer: Buffer;
  publicKey: KeyObject;
  notAfter: Date;
};

/** Reads one DER TLV at `offset`; returns its content bounds. */
function derElement(der: Buffer, offset: number): { tag: number; start: number; end: number } {
  const tag = der[offset];
  let length = der[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i++) length = (length << 8) | der[start + i];
    start += count;
  }
  const end = start + length;
  if (tag === undefined || end > der.length) throw new Error("zatca: malformed DER in certificate");
  return { tag, start, end };
}

/** Certificate ::= SEQUENCE { tbsCertificate, signatureAlgorithm, signatureValue BIT STRING } */
function certificateSignature(der: Buffer): Buffer {
  const outer = derElement(der, 0);
  const tbs = derElement(der, outer.start);
  const algorithm = derElement(der, tbs.end);
  const signature = derElement(der, algorithm.end);
  if (signature.tag !== 0x03) throw new Error("zatca: certificate signature is not a BIT STRING");
  return Buffer.from(der.subarray(signature.start + 1, signature.end)); // skip the unused-bits octet
}

export function readCertificate(base64: string): StampCertificate {
  const clean = base64.replace(/\s+/g, "");
  const der = Buffer.from(clean, "base64");
  const x509 = new X509Certificate(der);
  return {
    base64: clean,
    // Node prints the issuer one RDN per line in encoding order (DC=local first);
    // the samples write it reversed and comma-separated.
    issuerName: x509.issuer.split("\n").reverse().join(", "),
    serialNumber: BigInt(`0x${x509.serialNumber}`).toString(10),
    publicKeyDer: x509.publicKey.export({ type: "spki", format: "der" }),
    signatureDer: certificateSignature(der),
    publicKey: x509.publicKey,
    notAfter: new Date(x509.validTo),
  };
}

/** base64( hex( SHA-256( text ) ) ) — the encoding ZATCA uses for the two
 *  digests inside the signature (never for the invoice hash itself). */
function base64OfHexDigest(text: string): string {
  return Buffer.from(createHash("sha256").update(text, "utf8").digest("hex"), "utf8").toString("base64");
}

export function certificateDigest(certificateBase64: string): string {
  return base64OfHexDigest(certificateBase64.replace(/\s+/g, ""));
}

export type SignedPropertiesInput = {
  /** `xades:SigningTime` — local date-time without a zone suffix, as the samples
   *  write it (e.g. `2025-06-02T15:44:01`). */
  signingTime: string;
  certificateDigest: string;
  issuerName: string;
  serialNumber: string;
};

/** The block exactly as it sits inside the document. */
export function renderSignedProperties(input: SignedPropertiesInput): string {
  return `<xades:SignedProperties Id="xadesSignedProperties">
                                    <xades:SignedSignatureProperties>
                                        <xades:SigningTime>${input.signingTime}</xades:SigningTime>
                                        <xades:SigningCertificate>
                                            <xades:Cert>
                                                <xades:CertDigest>
                                                    <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                                                    <ds:DigestValue>${input.certificateDigest}</ds:DigestValue>
                                                </xades:CertDigest>
                                                <xades:IssuerSerial>
                                                    <ds:X509IssuerName>${input.issuerName}</ds:X509IssuerName>
                                                    <ds:X509SerialNumber>${input.serialNumber}</ds:X509SerialNumber>
                                                </xades:IssuerSerial>
                                            </xades:Cert>
                                        </xades:SigningCertificate>
                                    </xades:SignedSignatureProperties>
                                </xades:SignedProperties>`;
}

const XADES_DECLARATION = ' xmlns:xades="http://uri.etsi.org/01903/v1.3.2#"';
const DS_DECLARATION = ' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"';

/**
 * The digest of the block above, over the text ZATCA hashes: the same
 * characters with the two namespace declarations the block inherits written
 * out — `xmlns:xades` on the root, `xmlns:ds` on every `ds:` element.
 */
export function signedPropertiesDigest(input: SignedPropertiesInput): string {
  const hashed = renderSignedProperties(input)
    .replace("<xades:SignedProperties", `<xades:SignedProperties${XADES_DECLARATION}`)
    .replace(/<ds:(\w+)/g, (_match, name: string) => `<ds:${name}${DS_DECLARATION}`);
  return base64OfHexDigest(hashed);
}

export type UblExtensionsInput = {
  /** base64 invoice hash — `ds:DigestValue` of the invoice reference. */
  invoiceHash: string;
  /** base64 DER ECDSA signature. */
  signatureValue: string;
  /** base64 DER certificate. */
  certificate: string;
  signingTime: string;
};

/** The complete `ext:UBLExtensions` element for a stamped document. */
export function renderUblExtensions(input: UblExtensionsInput): string {
  const certificate = readCertificate(input.certificate);
  const properties: SignedPropertiesInput = {
    signingTime: input.signingTime,
    certificateDigest: certificateDigest(input.certificate),
    issuerName: certificate.issuerName,
    serialNumber: certificate.serialNumber,
  };
  const signedProperties = renderSignedProperties(properties);
  const propertiesDigest = signedPropertiesDigest(properties);
  return `<ext:UBLExtensions>
    <ext:UBLExtension>
        <ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>
        <ext:ExtensionContent>
            <sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">
                <sac:SignatureInformation>${" "}
                    <cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>
                    <sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>
                    <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Id="signature">
                        <ds:SignedInfo>
                            <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>
                            <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>
                            <ds:Reference Id="invoiceSignedData" URI="">
                                <ds:Transforms>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::ext:UBLExtensions)</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::cac:Signature)</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>
                                </ds:Transforms>
                                <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                                <ds:DigestValue>${input.invoiceHash}</ds:DigestValue>
                            </ds:Reference>
                            <ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">
                                <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                                <ds:DigestValue>${propertiesDigest}</ds:DigestValue>
                            </ds:Reference>
                        </ds:SignedInfo>
                        <ds:SignatureValue>${input.signatureValue}</ds:SignatureValue>
                        <ds:KeyInfo>
                            <ds:X509Data>
                                <ds:X509Certificate>${input.certificate}</ds:X509Certificate>
                            </ds:X509Data>
                        </ds:KeyInfo>
                        <ds:Object>
                            <xades:QualifyingProperties xmlns:xades="http://uri.etsi.org/01903/v1.3.2#" Target="signature">
                                ${signedProperties}
                            </xades:QualifyingProperties>
                        </ds:Object>
                    </ds:Signature>
                </sac:SignatureInformation>
            </sig:UBLDocumentSignatures>
        </ext:ExtensionContent>
    </ext:UBLExtension>
</ext:UBLExtensions>`;
}

function assertHash(invoiceHash: Buffer): void {
  if (invoiceHash.length !== 32) {
    throw new Error(`zatca: the stamp signs a 32-byte SHA-256 invoice hash, got ${invoiceHash.length} bytes`);
  }
}

/** Signs the raw invoice hash; returns base64 DER, i.e. `ds:SignatureValue`. */
export function signInvoiceHash(invoiceHash: Buffer, privateKeyPem: string): string {
  assertHash(invoiceHash);
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyDetails?.namedCurve !== "secp256k1") {
    throw new Error("zatca: the stamp key must be an EC key on secp256k1");
  }
  return sign("sha256", invoiceHash, { key, dsaEncoding: "der" }).toString("base64");
}

export function verifyInvoiceSignature(invoiceHash: Buffer, signatureBase64: string, publicKey: KeyObject): boolean {
  assertHash(invoiceHash);
  return verify("sha256", invoiceHash, { key: publicKey, dsaEncoding: "der" }, Buffer.from(signatureBase64, "base64"));
}
