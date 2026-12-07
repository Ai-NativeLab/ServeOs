import { roundQty, QTY_SCALE } from "@/server/inventory/uom";
import type { UnitOfMeasure } from "@/server/catalog/uom";
import type { CreatePoLineData } from "./actions";
import type { ReceiveLinePayload } from "./[id]/actions";

/**
 * Decimal entry for the PO forms (#160).
 *
 * The draft form and the receive dialog used to hold quantities and costs as
 * NUMBERS and re-derive them on every keystroke with `parseFloat(value) || 0`.
 * A number cannot represent "nothing typed yet", so every time the field went
 * through an empty or unparseable state — cleared before retyping, or a
 * leading "." — a 0 was written back under the cursor: ".5" became "05" (an
 * order of 5, not 0.5) and a cleared field became "02.5".
 *
 * The forms now keep the TEXT the user typed, exactly as `ReorderRuleForm`,
 * `SupplierItemCatalog` and `EnterInvoiceDialog` already do, and call these
 * once at submit. Kept out of the components so the rules are testable without
 * a browser; the keystroke behaviour itself is covered in
 * `tests/e2e/purchasing.spec.ts`.
 */

/**
 * The digits and separators a buyer here actually types, as the plain form
 * `Number` reads. Arabic-Indic digits (٠–٩) and their Persian/Urdu variants
 * (۰–۹) become 0–9; the Arabic decimal separator (٫), a comma and the Arabic
 * comma (،, what the comma key types on an Arabic layout) become ".".
 *
 * A comma is ALWAYS a decimal separator, never a thousands separator: "1,5" is
 * one and a half. Anything with more than one separator ("1,234.5") is left
 * for `parseDecimal` to refuse rather than guessed at — a wrong guess is an
 * order a thousand times too large or too small.
 */
function normalizeDecimalText(raw: string): string {
  return raw.trim()
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u066b,\u060c]/g, ".");
}

/** Digits with at most one decimal point and an optional sign. Deliberately
 *  NOT everything `Number()` reads: that includes exponent notation ("1e3" is
 *  a thousand), hex/binary/octal ("0x10" is sixteen) and "Infinity". */
const PLAIN_DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** What was typed, as a number — or `null` when the field is empty or is not a
 *  plain decimal number. Never 0 for "nothing": that is the defect this replaces. */
export function parseDecimal(raw: string): number | null {
  const text = normalizeDecimalText(raw);
  if (!PLAIN_DECIMAL.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/** Nothing typed at all — as opposed to something typed that is not a number.
 *  The two get different messages: "enter a quantity" is the wrong thing to
 *  say to someone looking at the "1e3" they just entered. */
const isBlank = (raw: string) => raw.trim() === "";

/** The smallest quantity that is still something once stored: quantities are
 *  kept at `QTY_SCALE` decimals, so anything that rounds to 0 there IS 0. */
const MIN_QTY = 1 / 10 ** QTY_SCALE;

const NOT_A_NUMBER = "must be a plain number, like 2.5";

export type DraftLineFields = {
  itemId: string;
  qtyOrdered: string;
  uom: UnitOfMeasure;
  unitCost: string;
  /** A fraction, as the select offers it: "0" or "0.14". */
  taxRate: string;
};

/**
 * The Subtotal column and the footer total. An unfinished field counts as 0
 * HERE ONLY — a preview has to show something mid-typing — and is refused at
 * submit by `buildDraftLines`. Snapped with `roundQty` the way the server
 * snaps before persisting, so the preview cannot quote a total the saved PO
 * will disagree with.
 */
export function previewLineAmount(line: DraftLineFields): number {
  const qty = parseDecimal(line.qtyOrdered) ?? 0;
  const cost = parseDecimal(line.unitCost) ?? 0;
  const tax = parseDecimal(line.taxRate) ?? 0;
  return roundQty(qty) * cost * (1 + tax);
}

/** The draft form's lines as the action's payload, or the first thing wrong
 *  with them. The action and the service re-validate; this is what makes the
 *  message name the line the buyer has to fix. */
export function buildDraftLines(lines: DraftLineFields[]): { lines: CreatePoLineData[] } | { error: string } {
  const out: CreatePoLineData[] = [];
  for (const [i, line] of lines.entries()) {
    const n = i + 1;
    const qtyOrdered = parseDecimal(line.qtyOrdered);
    if (qtyOrdered === null) {
      return { error: isBlank(line.qtyOrdered) ? `Line ${n}: enter a quantity` : `Line ${n}: quantity ${NOT_A_NUMBER}` };
    }
    if (qtyOrdered <= 0) return { error: `Line ${n}: quantity must be greater than 0` };
    // "Greater than zero" is judged on what will be STORED: 0.0004 passes the
    // check above and is 0.000 at the 3 decimals the server snaps to.
    if (roundQty(qtyOrdered) <= 0) return { error: `Line ${n}: quantity must be at least ${MIN_QTY}` };
    const unitCost = parseDecimal(line.unitCost);
    if (unitCost === null) {
      return { error: isBlank(line.unitCost) ? `Line ${n}: enter a unit cost` : `Line ${n}: unit cost ${NOT_A_NUMBER}` };
    }
    if (unitCost < 0) return { error: `Line ${n}: unit cost must be 0 or greater` };
    out.push({ itemId: line.itemId, qtyOrdered, uom: line.uom, unitCost, taxRate: parseDecimal(line.taxRate) || undefined });
  }
  return { lines: out };
}

/**
 * What is still to arrive on a PO line, as the text to pre-fill. Through
 * `roundQty`, because `10 - 6.6` is `3.4000000000000004` in floating point and
 * that is what the field used to show.
 */
export function remainingToReceive(qtyOrdered: number, qtyReceived: number): string {
  return String(roundQty(Math.max(0, qtyOrdered - qtyReceived)));
}

/** The receive dialog's typed quantities as the action's payload. A line typed
 *  as 0 received nothing and is left out; an EMPTY line is an error, because
 *  "nothing typed" is not the same statement as "none arrived". */
export function buildReceiptLines(
  lines: { id: string; itemNameEn: string; uom: UnitOfMeasure }[],
  typed: Record<string, string>,
  expiryAt: string,
): { lines: ReceiveLinePayload[] } | { error: string } {
  const out: ReceiveLinePayload[] = [];
  for (const line of lines) {
    const raw = typed[line.id] ?? "";
    const receivedQty = parseDecimal(raw);
    if (receivedQty === null) {
      return {
        error: isBlank(raw)
          ? `Enter the quantity received for ${line.itemNameEn} (0 if none arrived)`
          : `The quantity received for ${line.itemNameEn} ${NOT_A_NUMBER}`,
      };
    }
    if (receivedQty < 0) return { error: `The quantity received for ${line.itemNameEn} cannot be negative` };
    if (receivedQty === 0) continue;
    // Typed as more than nothing, stored as nothing: not the same statement as
    // a 0, so it is not skipped like one — the server would refuse it anyway.
    if (roundQty(receivedQty) <= 0) {
      return { error: `The quantity received for ${line.itemNameEn} must be at least ${MIN_QTY} (or 0 if none arrived)` };
    }
    out.push({ poLineId: line.id, receivedQty, uom: line.uom, expiryAt: expiryAt || null });
  }
  if (out.length === 0) return { error: "Enter at least one received quantity greater than 0" };
  return { lines: out };
}
