/**
 * G9: the catalog spreadsheet's CSV dialect. UTF-8 with a byte-order mark
 * (without it Excel reads Arabic as mojibake), CRLF line ends, RFC 4180
 * quoting. Pure: no database, no I/O.
 */

export const BOM = "﻿";

/** Characters that make a spreadsheet treat a cell as a formula (CSV injection). */
const FORMULA_START = /^[=+\-@\t\r]/;

/** Prefixes a formula-looking cell with `'`, which spreadsheets show as text. */
export function guardFormula(cell: string): string {
  return FORMULA_START.test(cell) ? `'${cell}` : cell;
}

/** Undoes guardFormula on import, so an exported file round-trips unchanged. */
export function unguardFormula(cell: string): string {
  return cell.startsWith("'") && FORMULA_START.test(cell.slice(1)) ? cell.slice(1) : cell;
}

function quote(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

export function serializeCsv(rows: string[][]): string {
  return BOM + rows.map((r) => r.map((c) => quote(guardFormula(c))).join(",")).join("\r\n") + "\r\n";
}

export type Delimiter = "," | ";";

/**
 * The file's field separator, read from its header line. Excel saves "CSV" with
 * a semicolon wherever the decimal separator is a comma (Arabic and most
 * European locales), so a header with more semicolons than commas outside
 * quotes is a semicolon file. Header cells are our fixed column names, so the
 * count is unambiguous for any file that has the right columns.
 */
export function detectDelimiter(input: string): Delimiter {
  const text = input.startsWith(BOM) ? input.slice(1) : input;
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes && (ch === "\n" || ch === "\r")) break;
    else if (!inQuotes && ch === ",") commas++;
    else if (!inQuotes && ch === ";") semis++;
  }
  return semis > commas ? ";" : ",";
}

/**
 * Parses a whole file. Throws on an unterminated quoted field. Blank lines are
 * dropped. The delimiter is detected from the header line unless given.
 */
export function parseCsv(input: string, delimiter: Delimiter = detectDelimiter(input)): string[][] {
  const text = input.startsWith(BOM) ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === "") { inQuotes = true; i++; continue; }
    if (ch === delimiter) { row.push(cell); cell = ""; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      row.push(cell); cell = "";
      rows.push(row); row = [];
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    cell += ch; i++;
  }
  if (inQuotes) throw new Error("CSV has an unterminated quote");
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN = "۰۱۲۳۴۵۶۷۸۹";

/** Arabic-Indic / Persian digits → ASCII, Arabic decimal separator → ".". */
export function normalizeDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(PERSIAN.indexOf(d)))
    .replace(/٫/g, ".");
}
