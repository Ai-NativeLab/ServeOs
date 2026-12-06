export type ParsedCount = { ok: true; value: number | null } | { ok: false };

const ARABIC_INDIC_ZERO = "٠".charCodeAt(0);
const PLAIN_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Reads a counted quantity as the operator typed it. The count sheet keeps its
 * fields as text and parses at submit, so a half-typed "12." is never coerced
 * mid-keystroke and an untouched field stays distinguishable from a zero.
 *
 * Deliberately stricter than `parseFloat`, which reads "12 kg" as 12 and "1e3"
 * as 1000: a count posts straight to the stock ledger, so a figure that is not
 * plainly a number is refused rather than guessed at. A comma is refused too,
 * because "1,500" and "1,5" cannot both be read correctly.
 */
export function parseCountedQty(text: string): ParsedCount {
  const normalised = text.trim()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - ARABIC_INDIC_ZERO))
    .replace("٫", ".");
  if (normalised === "") return { ok: true, value: null };
  return PLAIN_DECIMAL.test(normalised) ? { ok: true, value: Number(normalised) } : { ok: false };
}

/**
 * The variance the sheet shows beside a field as it is typed: counted minus
 * what the system holds, rounded to the three decimals the ledger stores.
 * null while there is nothing readable to compare.
 */
export function countVariance(systemQty: number, text: string): number | null {
  const parsed = parseCountedQty(text);
  if (!parsed.ok || parsed.value === null) return null;
  return Math.round((parsed.value - systemQty) * 1000) / 1000;
}

/** "+2", "−2.5", "0" — and a dash while there is nothing to compare. */
export function formatVariance(variance: number | null): string {
  if (variance === null) return "—";
  if (variance > 0) return `+${variance}`;
  return variance < 0 ? `−${Math.abs(variance)}` : "0";
}
