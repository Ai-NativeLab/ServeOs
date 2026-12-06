/**
 * A strict, minimal XML reader and a Canonical XML 1.1 writer — exactly as much
 * XML as a ZATCA UBL invoice uses, and nothing more.
 *
 * WHY THIS IS HAND-WRITTEN (design spec §5.2). The invoice hash is the SHA-256
 * of the document's canonical form, so canonicalisation sits in the signing
 * path of a legal tax document. The official samples carry their own digests,
 * which lets this ~200-line implementation be PROVEN (see `hash.test.ts`: five
 * official digests reproduced) rather than trusted. A general-purpose library
 * would add two runtime dependencies to do something already verified, and the
 * usual one implements C14N 1.0, not 1.1.
 *
 * WHAT IS DELIBERATELY UNSUPPORTED, and refused rather than approximated:
 *   - DOCTYPE / entity declarations — refused outright. That is also the whole
 *     XXE and entity-expansion surface, closed by construction.
 *   - Processing instructions other than the XML declaration.
 *   - `xml:*` attributes (xml:id, xml:base, xml:space, xml:lang). Their
 *     inheritance rules are the ONLY place C14N 1.1 differs from 1.0; no ZATCA
 *     document uses them, so they are refused instead of half-implemented.
 *
 * Comments are dropped: the algorithm ZATCA names,
 * `http://www.w3.org/2006/12/xml-c14n11`, is the without-comments variant.
 */

export type XmlAttribute = { name: string; value: string };

export type XmlElement = {
  kind: "element";
  /** Qualified name exactly as written, e.g. `cbc:ID`. */
  name: string;
  /** Namespace declarations made ON this element: prefix ("" = default) -> URI. */
  namespaces: Map<string, string>;
  /** Ordinary attributes, in document order; `xmlns*` live in `namespaces`. */
  attributes: XmlAttribute[];
  children: XmlNode[];
};

export type XmlText = { kind: "text"; value: string };
export type XmlNode = XmlElement | XmlText;

export class XmlSyntaxError extends Error {
  constructor(message: string, readonly offset: number) {
    super(`xml: ${message} (at offset ${offset})`);
    this.name = "XmlSyntaxError";
  }
}

const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Expands `&amp;`-style and numeric character references; nothing else exists
 *  without a DTD, and a DTD is refused. */
function decodeReferences(raw: string, offset: number): string {
  return raw.replace(/&([^;&]*);?/g, (match, body: string) => {
    if (!match.endsWith(";")) throw new XmlSyntaxError("unterminated entity reference", offset);
    if (body.startsWith("#x")) return String.fromCodePoint(parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(parseInt(body.slice(1), 10));
    const value = PREDEFINED_ENTITIES[body];
    if (value === undefined) throw new XmlSyntaxError(`unknown entity &${body};`, offset);
    return value;
  });
}

/** XML 1.0 §2.11: every line ending reaches the application as a single LF. */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** XML 1.0 §3.3.3 for CDATA-typed attributes: literal whitespace becomes a
 *  space; whitespace written as a character reference survives. */
function decodeAttributeValue(raw: string, offset: number): string {
  return decodeReferences(raw.replace(/[\t\n]/g, " "), offset);
}

const NAME = /[^\s=/<>"'&]+/y;
const SPACE = /\s*/y;

/** Parses a whole document and returns its root element. */
export function parseXml(source: string): XmlElement {
  const text = normalizeLineEndings(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
  let pos = 0;

  const fail = (message: string): never => {
    throw new XmlSyntaxError(message, pos);
  };
  const skipSpace = () => {
    SPACE.lastIndex = pos;
    SPACE.exec(text);
    pos = SPACE.lastIndex;
  };
  const readName = (): string => {
    NAME.lastIndex = pos;
    const match = NAME.exec(text);
    if (!match) return fail("expected a name");
    pos = NAME.lastIndex;
    return match[0];
  };
  const skipUntil = (terminator: string, what: string) => {
    const end = text.indexOf(terminator, pos);
    if (end < 0) fail(`unterminated ${what}`);
    pos = end + terminator.length;
  };
  /** Comments, the XML declaration and whitespace between top-level items. */
  const skipMisc = () => {
    for (;;) {
      skipSpace();
      if (text.startsWith("<!--", pos)) skipUntil("-->", "comment");
      else if (text.startsWith("<?xml", pos) && /\s/.test(text[pos + 5] ?? "")) skipUntil("?>", "XML declaration");
      else if (text.startsWith("<?", pos)) fail("processing instructions are not supported");
      else if (text.startsWith("<!", pos)) fail("DOCTYPE and entity declarations are refused");
      else return;
    }
  };

  const readElement = (): XmlElement => {
    pos++; // "<"
    const element: XmlElement = { kind: "element", name: readName(), namespaces: new Map(), attributes: [], children: [] };
    for (;;) {
      skipSpace();
      if (text.startsWith("/>", pos)) {
        pos += 2;
        return element;
      }
      if (text[pos] === ">") {
        pos++;
        break;
      }
      const attrOffset = pos;
      const name = readName();
      skipSpace();
      if (text[pos] !== "=") fail(`attribute ${name} has no value`);
      pos++;
      skipSpace();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") fail(`attribute ${name} value is not quoted`);
      const end = text.indexOf(quote, pos + 1);
      if (end < 0) fail(`unterminated value for attribute ${name}`);
      const raw = text.slice(pos + 1, end);
      if (raw.includes("<")) fail(`"<" in the value of attribute ${name}`);
      pos = end + 1;
      const value = decodeAttributeValue(raw, attrOffset);
      if (name === "xmlns") element.namespaces.set("", value);
      else if (name.startsWith("xmlns:")) element.namespaces.set(name.slice(6), value);
      else if (name.startsWith("xml:")) fail(`${name} is not supported`);
      else if (element.attributes.some((attr) => attr.name === name)) fail(`duplicate attribute ${name}`);
      else element.attributes.push({ name, value });
    }

    let buffer = "";
    const flush = () => {
      if (buffer) element.children.push({ kind: "text", value: buffer });
      buffer = "";
    };
    for (;;) {
      if (pos >= text.length) fail(`<${element.name}> is never closed`);
      if (text[pos] !== "<") {
        const next = text.indexOf("<", pos);
        const end = next < 0 ? text.length : next;
        buffer += decodeReferences(text.slice(pos, end), pos);
        pos = end;
      } else if (text.startsWith("</", pos)) {
        pos += 2;
        const closing = readName();
        if (closing !== element.name) fail(`</${closing}> closes <${element.name}>`);
        skipSpace();
        if (text[pos] !== ">") fail(`malformed end tag </${closing}`);
        pos++;
        flush();
        return element;
      } else if (text.startsWith("<!--", pos)) {
        skipUntil("-->", "comment");
      } else if (text.startsWith("<![CDATA[", pos)) {
        const end = text.indexOf("]]>", pos);
        if (end < 0) fail("unterminated CDATA section");
        buffer += text.slice(pos + 9, end);
        pos = end + 3;
      } else if (text.startsWith("<?", pos)) {
        fail("processing instructions are not supported");
      } else if (text.startsWith("<!", pos)) {
        fail("DOCTYPE and entity declarations are refused");
      } else {
        flush();
        element.children.push(readElement());
      }
    }
  };

  skipMisc();
  if (text[pos] !== "<") fail("expected the root element");
  const root = readElement();
  skipMisc();
  if (pos < text.length) fail("content after the root element");
  return root;
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r/g, "&#xD;");
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;").replace(/\n/g, "&#xA;").replace(/\r/g, "&#xD;");
}

function splitName(name: string): { prefix: string; local: string } {
  const colon = name.indexOf(":");
  return colon < 0 ? { prefix: "", local: name } : { prefix: name.slice(0, colon), local: name.slice(colon + 1) };
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Canonical XML 1.1 (without comments) of the tree rooted at `root`, treated as
 * a whole document: `root`'s own declarations are all the namespace context
 * there is. Returns a string; hash its UTF-8 bytes.
 */
export function canonicalize(root: XmlElement): string {
  const out: string[] = [];
  const write = (element: XmlElement, rendered: ReadonlyMap<string, string>, scope: ReadonlyMap<string, string>) => {
    const nextScope = new Map(scope);
    for (const [prefix, uri] of element.namespaces) nextScope.set(prefix, uri);

    // A declaration is emitted only where it changes what the OUTPUT already has
    // in scope — so a redundant re-declaration deeper in the tree disappears.
    const nextRendered = new Map(rendered);
    const declarations: [string, string][] = [];
    for (const [prefix, uri] of element.namespaces) {
      if ((rendered.get(prefix) ?? "") === uri) continue;
      declarations.push([prefix, uri]);
      nextRendered.set(prefix, uri);
    }
    declarations.sort((a, b) => byCodePoint(a[0], b[0]));

    // Attributes sort by namespace URI, then local name; an unprefixed
    // attribute is in NO namespace (not the default one) and so sorts first.
    const attributes = element.attributes
      .map((attr) => {
        const { prefix, local } = splitName(attr.name);
        const uri = prefix ? nextScope.get(prefix) : "";
        if (uri === undefined) throw new XmlSyntaxError(`attribute prefix ${prefix} is not declared`, 0);
        return { attr, uri, local };
      })
      .sort((a, b) => byCodePoint(a.uri, b.uri) || byCodePoint(a.local, b.local));

    out.push("<", element.name);
    for (const [prefix, uri] of declarations) {
      out.push(prefix ? ` xmlns:${prefix}="` : ' xmlns="', escapeAttribute(uri), '"');
    }
    for (const { attr } of attributes) out.push(" ", attr.name, '="', escapeAttribute(attr.value), '"');
    out.push(">");
    for (const child of element.children) {
      if (child.kind === "text") out.push(escapeText(child.value));
      else write(child, nextRendered, nextScope);
    }
    out.push("</", element.name, ">");
  };
  write(root, new Map(), new Map());
  return out.join("");
}

/** The namespace URI an element's own prefix resolves to, given the
 *  declarations in scope above it. */
export function resolveElementNamespace(element: XmlElement, scope: ReadonlyMap<string, string>): string {
  const { prefix } = splitName(element.name);
  return element.namespaces.get(prefix) ?? scope.get(prefix) ?? "";
}

export function localName(element: XmlElement): string {
  return splitName(element.name).local;
}

/** Concatenated text of an element's descendants. */
export function textContent(element: XmlElement): string {
  return element.children.map((child) => (child.kind === "text" ? child.value : textContent(child))).join("");
}

/** Depth-first search for the first descendant (or self) with this namespace
 *  URI and local name. */
export function findElement(
  root: XmlElement, namespaceUri: string, local: string, scope: ReadonlyMap<string, string> = new Map(),
): XmlElement | null {
  if (localName(root) === local && resolveElementNamespace(root, scope) === namespaceUri) return root;
  const nextScope = new Map(scope);
  for (const [prefix, uri] of root.namespaces) nextScope.set(prefix, uri);
  for (const child of root.children) {
    if (child.kind !== "element") continue;
    const found = findElement(child, namespaceUri, local, nextScope);
    if (found) return found;
  }
  return null;
}

/** Every descendant (and self) with this namespace URI and local name, in
 *  document order. */
export function findElements(
  root: XmlElement, namespaceUri: string, local: string, scope: ReadonlyMap<string, string> = new Map(),
): XmlElement[] {
  const found: XmlElement[] = [];
  if (localName(root) === local && resolveElementNamespace(root, scope) === namespaceUri) found.push(root);
  const nextScope = new Map(scope);
  for (const [prefix, uri] of root.namespaces) nextScope.set(prefix, uri);
  for (const child of root.children) {
    if (child.kind === "element") found.push(...findElements(child, namespaceUri, local, nextScope));
  }
  return found;
}
