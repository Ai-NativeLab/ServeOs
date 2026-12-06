import { describe, it, expect } from "vitest";
import { canonicalize, parseXml, XmlSyntaxError } from "./xml";

const c14n = (xml: string) => canonicalize(parseXml(xml));

describe("canonicalize", () => {
  it("drops the XML declaration and comments, and expands empty elements", () => {
    expect(c14n('<?xml version="1.0"?>\n<a><!-- c --><b/></a>\n')).toBe("<a><b></b></a>");
  });

  it("orders namespace declarations by prefix and attributes by namespace then local name", () => {
    expect(c14n('<a xmlns:z="urn:z" xmlns:b="urn:b" z:k="1" b:k="2" plain="3" xmlns="urn:d"/>'))
      .toBe('<a xmlns="urn:d" xmlns:b="urn:b" xmlns:z="urn:z" plain="3" b:k="2" z:k="1"></a>');
  });

  it("omits a namespace declaration the output already has in scope", () => {
    expect(c14n('<a xmlns:p="urn:p"><p:b xmlns:p="urn:p"/></a>')).toBe('<a xmlns:p="urn:p"><p:b></p:b></a>');
  });

  it("re-escapes text and attribute values in canonical form", () => {
    expect(c14n('<a t="x&quot;&#10;&lt;">1 &lt; 2 &amp; 3 &gt; 2<![CDATA[<&>]]></a>'))
      .toBe('<a t="x&quot;&#xA;&lt;">1 &lt; 2 &amp; 3 &gt; 2&lt;&amp;&gt;</a>');
  });

  it("normalizes CRLF line endings to LF", () => {
    expect(c14n("<a>\r\n<b/>\r\n</a>")).toBe("<a>\n<b></b>\n</a>");
  });
});

describe("parseXml refuses what it does not implement", () => {
  it.each([
    ["a DOCTYPE", '<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>'],
    ["an undeclared entity", "<a>&x;</a>"],
    ["a processing instruction", "<a><?php x ?></a>"],
    ["an xml: attribute", '<a xml:id="x"/>'],
    ["mismatched tags", "<a><b></a></b>"],
    ["trailing content", "<a/><b/>"],
  ])("%s", (_label, xml) => {
    expect(() => parseXml(xml)).toThrow(XmlSyntaxError);
  });
});
