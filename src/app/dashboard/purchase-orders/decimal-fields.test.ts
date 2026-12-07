import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseDecimal, buildDraftLines, buildReceiptLines, remainingToReceive, previewLineAmount } from "./decimal-fields";

/**
 * #160 — the PO forms held quantities and costs as numbers and re-derived them
 * on every keystroke with `parseFloat(value) || 0`. Whenever the field passed
 * through an empty or unparseable state (cleared before retyping, or a leading
 * "."), that wrote a 0 back under the cursor: ".5" became 5 and a cleared
 * field became "02.5". The forms now keep the text as typed and call these
 * once, at submit.
 */

describe("parseDecimal", () => {
  it.each([["2.5", 2.5], ["0.001", 0.001], ["0.0035", 0.0035], [".5", 0.5], ["2.", 2], [" 10 ", 10], ["0", 0]])(
    "reads %j as %d", (raw, n) => expect(parseDecimal(raw)).toBe(n),
  );

  // "1,5" used to be listed here. The review asked for a comma to be read as
  // the decimal separator it is on most of this product's keyboards; it is
  // covered below, as 1.5.
  it.each(["", "   ", ".", "-", "abc", "Infinity", "NaN"])("reads %j as no value — never as 0", (raw) => {
    expect(parseDecimal(raw)).toBeNull();
  });

  // #160 review: `Number()` accepts far more than a quantity or a price. "1e3"
  // is a thousand, "0x10" is sixteen — neither is something a buyer means.
  it.each(["1e3", "1E3", "2e-3", "1e", "0x10", "0b11", "0o7", "1_000", "+-1", "--1"])(
    "refuses %j: exponent and other programmer notation is not a number here", (raw) => {
      expect(parseDecimal(raw)).toBeNull();
    },
  );

  it.each([
    ["1,5", 1.5], ["0,001", 0.001], [",5", 0.5], ["2,", 2],
    ["٢٫٥", 2.5], ["١٢", 12], ["٠٫٠٠١", 0.001], ["٢.٥", 2.5], ["٢,٥", 2.5], ["١٢٫٥٠", 12.5], [" ٣ ", 3],
    ["۲٫۵", 2.5], // Extended Arabic-Indic digits (Persian/Urdu keyboards)
    ["٢،٥", 2.5], // the Arabic comma, which is what the comma key types on an Arabic layout
    ["-٢٫٥", -2.5],
  ])("reads %j as %d — Arabic-Indic digits, the Arabic decimal separator and a comma are normalised", (raw, n) => {
    expect(parseDecimal(raw)).toBe(n);
  });

  it.each(["1,234.5", "1.234,5", "1,2,3", "1.2.3", "١٬٢٣٤", "1 5", "٢٫٥٫١"])(
    "refuses %j: one separator at most — a thousands separator is never guessed at", (raw) => {
      expect(parseDecimal(raw)).toBeNull();
    },
  );
});

const line = (over: Partial<Parameters<typeof buildDraftLines>[0][number]> = {}) => ({
  itemId: "item-1", qtyOrdered: "2.5", uom: "kg" as const, unitCost: "0.0035", taxRate: "0", ...over,
});

describe("buildDraftLines", () => {
  it("parses each field once, keeping sub-unit quantities and sub-cent costs exact", () => {
    expect(buildDraftLines([line(), line({ itemId: "item-2", qtyOrdered: "0.001", unitCost: "12", taxRate: "0.14" })])).toEqual({
      lines: [
        { itemId: "item-1", qtyOrdered: 2.5, uom: "kg", unitCost: 0.0035, taxRate: undefined },
        { itemId: "item-2", qtyOrdered: 0.001, uom: "kg", unitCost: 12, taxRate: 0.14 },
      ],
    });
  });

  it("reports an empty quantity as a validation error naming the line, not as 0", () => {
    expect(buildDraftLines([line(), line({ qtyOrdered: "" })])).toEqual({ error: "Line 2: enter a quantity" });
  });

  it("reports an empty unit cost as a validation error, not as a free line", () => {
    expect(buildDraftLines([line({ unitCost: "" })])).toEqual({ error: "Line 1: enter a unit cost" });
  });

  it("still lets a deliberate zero cost through — the buyer typed it", () => {
    expect(buildDraftLines([line({ unitCost: "0" })])).toMatchObject({ lines: [{ unitCost: 0 }] });
  });

  it.each(["0", "-1"])("refuses a quantity of %s", (qtyOrdered) => {
    expect(buildDraftLines([line({ qtyOrdered })])).toEqual({ error: "Line 1: quantity must be greater than 0" });
  });

  // The server stores a quantity at 3 decimals. 0.0004 is "greater than 0" as
  // typed and 0.000 as stored — so the check is on what will be stored.
  it("refuses a quantity that rounds to zero at the precision it is stored at", () => {
    expect(buildDraftLines([line({ qtyOrdered: "0.0004" })])).toEqual({ error: "Line 1: quantity must be at least 0.001" });
    expect(buildDraftLines([line({ qtyOrdered: "٠٫٠٠٠٤" })])).toEqual({ error: "Line 1: quantity must be at least 0.001" });
  });

  it("accepts the smallest quantity that survives rounding", () => {
    expect(buildDraftLines([line({ qtyOrdered: "0.0005" })])).toMatchObject({ lines: [{ qtyOrdered: 0.0005 }] });
    expect(buildDraftLines([line({ qtyOrdered: "0.001" })])).toMatchObject({ lines: [{ qtyOrdered: 0.001 }] });
  });

  it("says a typed value is not a number, rather than that the field is empty", () => {
    expect(buildDraftLines([line({ qtyOrdered: "1e3" })])).toEqual({ error: "Line 1: quantity must be a plain number, like 2.5" });
    expect(buildDraftLines([line({ unitCost: "12.5.0" })])).toEqual({ error: "Line 1: unit cost must be a plain number, like 2.5" });
  });

  it("builds the same payload from Arabic-Indic digits as from Latin ones", () => {
    expect(buildDraftLines([line({ qtyOrdered: "٢٫٥", unitCost: "١٢,٥٠" })])).toEqual({
      lines: [{ itemId: "item-1", qtyOrdered: 2.5, uom: "kg", unitCost: 12.5, taxRate: undefined }],
    });
  });

  it("refuses a negative unit cost", () => {
    expect(buildDraftLines([line({ unitCost: "-0.5" })])).toEqual({ error: "Line 1: unit cost must be 0 or greater" });
  });
});

describe("the PO forms let these characters be typed (#160)", () => {
  // `type="number"` makes Chrome drop every character that is not an ASCII
  // digit, ".", "-", "+" or "e" as it is typed — so Arabic-Indic digits and the
  // Arabic decimal separator never reached the field, whatever the parser
  // accepts. A component cannot be rendered in this (node) environment, so the
  // input type is pinned by source; the typing itself is in tests/e2e/purchasing.spec.ts.
  it.each([
    ["new/DraftPoForm.tsx", 2],
    ["[id]/ReceiveStockDialog.tsx", 1],
  ])("%s uses text inputs with a decimal keypad, not type=number", (file, decimalInputs) => {
    const source = readFileSync(path.join(__dirname, file), "utf8");
    expect(source).not.toContain('type="number"');
    expect(source.match(/inputMode="decimal"/g) ?? []).toHaveLength(decimalInputs);
  });
});

describe("previewLineAmount", () => {
  it("reads Arabic-Indic digits too, so the preview is not 0 while the buyer types them", () => {
    expect(previewLineAmount(line({ qtyOrdered: "١٠", unitCost: "١٢٫٥", taxRate: "0" }))).toBeCloseTo(125, 6);
  });

  it("prices what is typed so far and treats an unfinished field as 0 for the preview only", () => {
    expect(previewLineAmount(line({ qtyOrdered: "10", unitCost: "12.5", taxRate: "0.14" }))).toBeCloseTo(142.5, 6);
    expect(previewLineAmount(line({ qtyOrdered: "", unitCost: "12.5" }))).toBe(0);
    expect(previewLineAmount(line({ qtyOrdered: "2", unitCost: "." }))).toBe(0);
  });
});

describe("remainingToReceive", () => {
  it("is a clean decimal — 10 less 6.6 is 3.4, not 3.4000000000000004", () => {
    expect(remainingToReceive(10, 6.6)).toBe("3.4");
  });

  it("never goes below zero when more than ordered has arrived", () => {
    expect(remainingToReceive(5, 7)).toBe("0");
  });
});

const poLines = [
  { id: "l1", itemNameEn: "Saffron", uom: "kg" as const },
  { id: "l2", itemNameEn: "Tomatoes", uom: "kg" as const },
];

describe("buildReceiptLines", () => {
  it("parses the typed quantities and leaves out the lines that received nothing", () => {
    expect(buildReceiptLines(poLines, { l1: "2.5", l2: "0" }, "")).toEqual({
      lines: [{ poLineId: "l1", receivedQty: 2.5, uom: "kg", expiryAt: null }],
    });
  });

  it("carries the lot expiry onto every received line", () => {
    expect(buildReceiptLines(poLines, { l1: "1", l2: "0.001" }, "2027-01-31")).toMatchObject({
      lines: [{ poLineId: "l1", expiryAt: "2027-01-31" }, { poLineId: "l2", receivedQty: 0.001, expiryAt: "2027-01-31" }],
    });
  });

  it("reports an empty quantity as a validation error naming the item, not as 0", () => {
    expect(buildReceiptLines(poLines, { l1: "2.5", l2: "" }, "")).toEqual({
      error: "Enter the quantity received for Tomatoes (0 if none arrived)",
    });
  });

  it("refuses a negative quantity", () => {
    expect(buildReceiptLines(poLines, { l1: "-1", l2: "0" }, "")).toEqual({
      error: "The quantity received for Saffron cannot be negative",
    });
  });

  // 0 means "none arrived" and is skipped. 0.0004 is not that statement: it is
  // an amount the server would store as 0.000 and refuse. Say so here.
  it("refuses a quantity that rounds to zero instead of treating it as none arrived", () => {
    expect(buildReceiptLines(poLines, { l1: "0.0004", l2: "1" }, "")).toEqual({
      error: "The quantity received for Saffron must be at least 0.001 (or 0 if none arrived)",
    });
  });

  it("reads Arabic-Indic digits and a comma, and says when a value is not a number", () => {
    expect(buildReceiptLines(poLines, { l1: "٢٫٥", l2: "0,5" }, "")).toMatchObject({
      lines: [{ poLineId: "l1", receivedQty: 2.5 }, { poLineId: "l2", receivedQty: 0.5 }],
    });
    expect(buildReceiptLines(poLines, { l1: "1e2", l2: "0" }, "")).toEqual({
      error: "The quantity received for Saffron must be a plain number, like 2.5",
    });
  });

  it("refuses a receipt with nothing on it", () => {
    expect(buildReceiptLines(poLines, { l1: "0", l2: "0" }, "")).toEqual({
      error: "Enter at least one received quantity greater than 0",
    });
  });
});
