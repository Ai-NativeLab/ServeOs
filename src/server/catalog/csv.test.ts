import { describe, it, expect } from "vitest";
import { parseCsv, serializeCsv, guardFormula, unguardFormula, normalizeDigits, detectDelimiter, BOM } from "./csv";

describe("csv", () => {
  it("serialises with a byte-order mark, CRLF line ends and RFC 4180 quoting", () => {
    const out = serializeCsv([["sku", "name_ar"], ["A-1", 'شاي "أحمر", كبير'], ["B", "line1\nline2"]]);
    expect(out.startsWith(BOM)).toBe(true);
    expect(out).toBe(`${BOM}sku,name_ar\r\nA-1,"شاي ""أحمر"", كبير"\r\nB,"line1\nline2"\r\n`);
  });

  it("parses what it writes, BOM and all", () => {
    const rows = [["sku", "name_en", "name_ar"], ["A,1", 'Say "hi"', "مرحبا\nبكم"], ["", "", ""]];
    expect(parseCsv(serializeCsv(rows))).toEqual(rows);
  });

  it("parses LF and CRLF files and ignores trailing blank lines", () => {
    expect(parseCsv("a,b\nc,d\n\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseCsv("a,b\r\nc,d\r\n")).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("detects a semicolon-delimited file from its header line, ignoring quoted separators", () => {
    expect(detectDelimiter("sku;name_en;price\r\nA;Tea, green;1")).toBe(";");
    expect(detectDelimiter(`${BOM}sku;name_en\nA;B`)).toBe(";");
    expect(detectDelimiter('sku,"a;b;c",price\nA,B,C')).toBe(",");
    expect(detectDelimiter("sku")).toBe(",");
    expect(parseCsv('sku;name\r\nA;"x;y"\r\n')).toEqual([["sku", "name"], ["A", "x;y"]]);
    expect(parseCsv("a,b;c\n1,2;3\n")).toEqual([["a", "b;c"], ["1", "2;3"]]);
  });

  it("refuses an unterminated quote", () => {
    expect(() => parseCsv('a,"b\nc')).toThrow(/quote/);
  });

  it("guards cells a spreadsheet would run as a formula", () => {
    for (const bad of ["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx", '=HYPERLINK("http://e")']) {
      expect(guardFormula(bad)).toBe(`'${bad}`);
    }
    expect(guardFormula("Tea")).toBe("Tea");
    expect(guardFormula("12.50")).toBe("12.50");
    expect(guardFormula("")).toBe("");
    const out = serializeCsv([["=cmd|' /C calc'!A0"]]);
    expect(out).toContain("'=cmd");
  });

  it("round-trips a guarded cell", () => {
    expect(unguardFormula("'=1+1")).toBe("=1+1");
    expect(unguardFormula("'-5")).toBe("-5");
    expect(unguardFormula("'quoted")).toBe("'quoted");
    expect(unguardFormula("plain")).toBe("plain");
  });

  it("normalises Arabic-Indic and Persian digits and the Arabic decimal separator", () => {
    expect(normalizeDigits("١٢٫٥٠")).toBe("12.50");
    expect(normalizeDigits("۱۲۳")).toBe("123");
    expect(normalizeDigits("12.5")).toBe("12.5");
  });
});
