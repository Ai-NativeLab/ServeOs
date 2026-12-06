import { describe, it, expect } from "vitest";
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

  it.each(["", "   ", ".", "-", "abc", "1,5", "Infinity", "NaN"])("reads %j as no value — never as 0", (raw) => {
    expect(parseDecimal(raw)).toBeNull();
  });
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

  it("refuses a negative unit cost", () => {
    expect(buildDraftLines([line({ unitCost: "-0.5" })])).toEqual({ error: "Line 1: unit cost must be 0 or greater" });
  });
});

describe("previewLineAmount", () => {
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

  it("refuses a receipt with nothing on it", () => {
    expect(buildReceiptLines(poLines, { l1: "0", l2: "0" }, "")).toEqual({
      error: "Enter at least one received quantity greater than 0",
    });
  });
});
