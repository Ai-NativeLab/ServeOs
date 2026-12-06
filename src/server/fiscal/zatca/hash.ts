import { createHash } from "node:crypto";
import {
  canonicalize, localName, parseXml, resolveElementNamespace, textContent, type XmlElement,
} from "./xml";

export const UBL_NS = {
  invoice: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
  cac: "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
  cbc: "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
  ext: "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2",
  ds: "http://www.w3.org/2000/09/xmldsig#",
  xades: "http://uri.etsi.org/01903/v1.3.2#",
} as const;

/**
 * The three subtrees ZATCA excludes from the invoice hash — the `ds:Transforms`
 * of the invoice reference (Security Features §2.3.3, 1.3.1) and Technical
 * Guidelines §5.2 Step 1:
 *
 *   not(//ancestor-or-self::ext:UBLExtensions)
 *   not(//ancestor-or-self::cac:Signature)
 *   not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])
 */
function isExcludedFromHash(element: XmlElement, scope: ReadonlyMap<string, string>): boolean {
  const namespace = resolveElementNamespace(element, scope);
  const local = localName(element);
  if (namespace === UBL_NS.ext && local === "UBLExtensions") return true;
  if (namespace !== UBL_NS.cac) return false;
  if (local === "Signature") return true;
  if (local !== "AdditionalDocumentReference") return false;
  const inner = new Map(scope);
  for (const [prefix, uri] of element.namespaces) inner.set(prefix, uri);
  return element.children.some((child) =>
    child.kind === "element" && localName(child) === "ID" &&
    resolveElementNamespace(child, inner) === UBL_NS.cbc && textContent(child).trim() === "QR");
}

/** A copy of the tree without the excluded subtrees. Surrounding whitespace
 *  text nodes are KEPT — the XPath filter removes nodes, not the space around
 *  them, and the official digests only reproduce when it is left in place. */
function withoutExcluded(element: XmlElement, scope: ReadonlyMap<string, string>): XmlElement {
  const inner = new Map(scope);
  for (const [prefix, uri] of element.namespaces) inner.set(prefix, uri);
  return {
    ...element,
    children: element.children
      .filter((child) => child.kind === "text" || !isExcludedFromHash(child, inner))
      .map((child) => (child.kind === "text" ? child : withoutExcluded(child, inner))),
  };
}

/** The canonical bytes that are hashed, as a string — exposed so the builder's
 *  round-trip test can compare them with what it emitted. */
export function hashableCanonicalForm(invoiceXml: string): string {
  return canonicalize(withoutExcluded(parseXml(invoiceXml), new Map()));
}

/** The invoice hash as raw bytes (32). This, not its base64 text, is what the
 *  cryptographic stamp signs. */
export function invoiceHashBytes(invoiceXml: string): Buffer {
  return createHash("sha256").update(hashableCanonicalForm(invoiceXml), "utf8").digest();
}

/**
 * ZATCA's invoice hash: base64 of the SHA-256 of the C14N 1.1 form of the
 * invoice with the cryptographic stamp, the `cac:Signature` marker and the QR
 * reference removed. It is `ds:DigestValue` of the invoice reference, the
 * `invoiceHash` of the reporting/clearance request body, QR tag 6, and the next
 * document's previous-invoice hash.
 */
export function invoiceHash(invoiceXml: string): string {
  return invoiceHashBytes(invoiceXml).toString("base64");
}
