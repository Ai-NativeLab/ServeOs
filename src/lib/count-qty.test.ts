import { describe, it, expect } from "vitest";
import {
  parseCountedQty, countVariance, formatVariance, countQtyProblem, readCountedQty, countQtyMessage,
  changedCountEntries, MAX_COUNT_QTY,
} from "./count-qty";

describe("parseCountedQty", () => {
  it("reads a typed decimal as a number", () => {
    expect(parseCountedQty("12.5")).toEqual({ ok: true, value: 12.5 });
    expect(parseCountedQty(" 7 ")).toEqual({ ok: true, value: 7 });
    expect(parseCountedQty("0")).toEqual({ ok: true, value: 0 });
    expect(parseCountedQty(".25")).toEqual({ ok: true, value: 0.25 });
  });

  it("treats an empty field as not counted, which is not the same as zero", () => {
    expect(parseCountedQty("")).toEqual({ ok: true, value: null });
    expect(parseCountedQty("   ")).toEqual({ ok: true, value: null });
  });

  it("rejects anything that is not a plain non-negative decimal", () => {
    for (const bad of ["abc", "-3", "1.2.3", "1e3", "12 kg", "0x10", "Infinity", "NaN", "+4", "1,5", "."]) {
      expect(parseCountedQty(bad), bad).toEqual({ ok: false });
    }
  });

  it("reads Arabic-Indic digits and the Arabic decimal separator, as an Egyptian keyboard types them", () => {
    expect(parseCountedQty("١٢٫٥")).toEqual({ ok: true, value: 12.5 });
    expect(parseCountedQty("٧")).toEqual({ ok: true, value: 7 });
  });
});

describe("countVariance", () => {
  it("is counted minus system, at the ledger's three decimals", () => {
    expect(countVariance(10, "7.5")).toBe(-2.5);
    expect(countVariance(4, "6")).toBe(2);
    expect(countVariance(0.3, "0.1")).toBe(-0.2); // not -0.19999999999999998
  });

  it("has no value while the field is empty or unreadable", () => {
    expect(countVariance(10, "")).toBeNull();
    expect(countVariance(10, "abc")).toBeNull();
  });
});

describe("formatVariance", () => {
  it("signs a surplus and a shortage so the direction is never a guess", () => {
    expect(formatVariance(2)).toBe("+2");
    expect(formatVariance(-2.5)).toBe("−2.5");
    expect(formatVariance(0)).toBe("0");
    expect(formatVariance(null)).toBe("—");
  });
});

describe("countQtyProblem", () => {
  it("accepts only whole numbers for an item counted in whole units", () => {
    expect(countQtyProblem(3, "each")).toBeNull();
    expect(countQtyProblem(0, "each")).toBeNull();
    expect(countQtyProblem(2.5, "each")).toBe("whole_units");
  });

  it("accepts up to three decimals for a weighed or measured item, and refuses more rather than rounding", () => {
    for (const uom of ["g", "kg", "ml", "l"]) {
      expect(countQtyProblem(2.5, uom), uom).toBeNull();
      expect(countQtyProblem(0.125, uom), uom).toBeNull();
      expect(countQtyProblem(0.1234, uom), uom).toBe("too_many_decimals");
    }
    expect(countQtyProblem(123456789.123, "g")).toBeNull(); // large and exact is still exact
    expect(countQtyProblem(1e-7, "g")).toBe("too_many_decimals");
  });

  it("caps a quantity no shelf could hold", () => {
    expect(countQtyProblem(MAX_COUNT_QTY, "g")).toBeNull();
    expect(countQtyProblem(MAX_COUNT_QTY + 1, "g")).toBe("quantity_too_large");
    expect(countQtyProblem(1e12, "each")).toBe("quantity_too_large");
  });
});

describe("readCountedQty", () => {
  it("reads a field against the unit the item is counted in", () => {
    expect(readCountedQty("7.5", "g")).toEqual({ ok: true, value: 7.5 });
    expect(readCountedQty("", "each")).toEqual({ ok: true, value: null });
    expect(readCountedQty("2.5", "each")).toEqual({ ok: false, problem: "whole_units" });
    expect(readCountedQty("2.0", "each")).toEqual({ ok: true, value: 2 });
    expect(readCountedQty("1.2345", "kg")).toEqual({ ok: false, problem: "too_many_decimals" });
    expect(readCountedQty("99999999999", "g")).toEqual({ ok: false, problem: "quantity_too_large" });
    expect(readCountedQty("7,5", "g")).toEqual({ ok: false, problem: "not_a_number" });
  });

  it("says what is wrong in the operator's words", () => {
    expect(countQtyMessage("whole_units")).toBe("this item is counted in whole units, so enter a whole number");
    expect(countQtyMessage("too_many_decimals")).toBe("enter at most 3 decimal places");
    expect(countQtyMessage("quantity_too_large")).toBe("that quantity is larger than a count can record");
    expect(countQtyMessage("not_a_number")).toBe("enter a number of zero or more, or leave it empty");
  });
});

describe("changedCountEntries", () => {
  const rows = [
    { itemId: "eggs", nameEn: "Eggs", baseUom: "each", countedQty: null, version: 1, movementQty: 0, acknowledgedMovementQty: null },
    { itemId: "flour", nameEn: "Flour", baseUom: "g", countedQty: 7.5, version: 4, movementQty: -3, acknowledgedMovementQty: null },
    { itemId: "sugar", nameEn: "Sugar", baseUom: "g", countedQty: 2, version: 2, movementQty: 0, acknowledgedMovementQty: null },
  ];

  it("sends only the lines whose field differs from what is saved, each with the version it was typed against", () => {
    const sheet = changedCountEntries(rows, { eggs: "", flour: "7.50", sugar: "3" }, {});
    // Eggs untouched and blank, flour retyped to the same number: neither is sent.
    expect(sheet).toEqual({ entries: [{ itemId: "sugar", countedQty: 3, expectedVersion: 2 }] });
  });

  it("sends a cleared field as a withdrawal of that line, and a ticked acknowledgement with the movement shown", () => {
    expect(changedCountEntries(rows, { eggs: "", flour: "7.5", sugar: "" }, { flour: true })).toEqual({
      entries: [
        { itemId: "flour", countedQty: 7.5, expectedVersion: 4, acknowledgeMovementQty: -3 },
        { itemId: "sugar", countedQty: null, expectedVersion: 2 },
      ],
    });
  });

  it("stops at the first unreadable field and names the item", () => {
    expect(changedCountEntries(rows, { eggs: "2.5", flour: "7.5", sugar: "2" }, {})).toEqual({
      error: "Eggs: this item is counted in whole units, so enter a whole number",
    });
  });
});
