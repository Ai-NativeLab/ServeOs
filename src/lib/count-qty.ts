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

/**
 * The most a count line can record, in the item's base unit. Far above any
 * real shelf (a thousand tonnes in grams); it exists so a slipped key or a
 * hand-built request cannot post a figure that only reads as a mistake once it
 * is already in the ledger.
 */
export const MAX_COUNT_QTY = 1_000_000_000;

/** The ledger's scale: a weighed or measured item is counted to three decimals. */
const MEASURED_DECIMALS = 3;

export type CountQtyProblem = "whole_units" | "too_many_decimals" | "quantity_too_large";

/**
 * Decimal places in a number as written. Read from the shortest decimal form
 * rather than by multiplying, because 123456789.123 × 1000 is not an integer in
 * floating point even though the figure has exactly three decimals.
 */
function decimalPlaces(value: number): number {
  const text = String(value);
  if (text.includes("e")) return value < 1 ? Infinity : 0; // 1e-7 has seven; 1e21 has none
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

/**
 * What is wrong with a counted quantity for an item held in `baseUom`, if
 * anything. Counts are entered in the item's base unit, so an item held in
 * `each` takes whole numbers only — half a box is not a count — and anything
 * else takes up to the three decimals the ledger stores. A finer figure is
 * REFUSED, never rounded: silently posting 0.123 for a typed 0.1234 is a
 * variance nobody entered.
 *
 * Shared by the sheet (as it is typed) and the service (as it is saved), so the
 * two cannot disagree about what a valid count is.
 */
export function countQtyProblem(value: number, baseUom: string): CountQtyProblem | null {
  if (value > MAX_COUNT_QTY) return "quantity_too_large";
  const places = decimalPlaces(value);
  if (baseUom === "each") return places > 0 ? "whole_units" : null;
  return places > MEASURED_DECIMALS ? "too_many_decimals" : null;
}

export type ReadCount =
  | { ok: true; value: number | null }
  | { ok: false; problem: CountQtyProblem | "not_a_number" };

/** A field read against the unit its item is counted in. */
export function readCountedQty(text: string, baseUom: string): ReadCount {
  const parsed = parseCountedQty(text);
  if (!parsed.ok) return { ok: false, problem: "not_a_number" };
  if (parsed.value === null) return parsed;
  const problem = countQtyProblem(parsed.value, baseUom);
  return problem ? { ok: false, problem } : parsed;
}

export function countQtyMessage(problem: CountQtyProblem | "not_a_number"): string {
  switch (problem) {
    case "whole_units": return "this item is counted in whole units, so enter a whole number";
    case "too_many_decimals": return "enter at most 3 decimal places";
    case "quantity_too_large": return "that quantity is larger than a count can record";
    case "not_a_number": return "enter a number of zero or more, or leave it empty";
  }
}

/** What the sheet needs to know about a saved line to tell whether its field changed. */
export type SavedCountLine = {
  itemId: string; nameEn: string; baseUom: string; countedQty: number | null;
  version: number; movementQty: number; acknowledgedMovementQty: number | null;
};

/** One changed line as the sheet sends it. Structurally the service's `CountEntry`. */
export type ChangedCountEntry = {
  itemId: string; countedQty: number | null; expectedVersion: number; acknowledgeMovementQty?: number;
};

const sameQty = (a: number | null, b: number | null): boolean =>
  a === null || b === null ? a === b : Math.abs(a - b) < 0.0005;

/**
 * The lines the operator actually changed, and nothing else.
 *
 * The sheet used to post every row, so a blank field on a page loaded an hour
 * ago deleted the line a colleague had counted since. A row is sent only when
 * its field differs from the saved figure (or its movement has just been
 * acknowledged), with the version it was typed against so the server can refuse
 * it if that line has moved on.
 */
export function changedCountEntries(
  rows: SavedCountLine[], values: Record<string, string>, acknowledged: Record<string, boolean>,
): { entries: ChangedCountEntry[] } | { error: string } {
  const entries: ChangedCountEntry[] = [];
  for (const row of rows) {
    const read = readCountedQty(values[row.itemId] ?? "", row.baseUom);
    if (!read.ok) return { error: `${row.nameEn}: ${countQtyMessage(read.problem)}` };
    const acknowledging = acknowledged[row.itemId] === true && row.movementQty !== 0
      && !sameQty(row.acknowledgedMovementQty, row.movementQty);
    if (sameQty(read.value, row.countedQty) && !acknowledging) continue;
    entries.push({
      itemId: row.itemId, countedQty: read.value, expectedVersion: row.version,
      ...(acknowledging ? { acknowledgeMovementQty: row.movementQty } : {}),
    });
  }
  return { entries };
}
