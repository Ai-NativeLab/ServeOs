import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { CountSheet } from "./CountSheet";
import { CountRecord } from "./CountRecord";

const at = new Date("2026-12-01T09:00:00Z");
const line = { snapshotAt: at, version: 1, movementQty: 0, acknowledgedMovementQty: null, needsReview: false };
const rows = [
  { ...line, itemId: "a", nameEn: "Eggs", baseUom: "each", systemQty: 4, countedQty: null, varianceQty: null },
  { ...line, itemId: "b", nameEn: "Flour", baseUom: "g", systemQty: 10, countedQty: 7.5, varianceQty: -2.5 },
  { ...line, itemId: "c", nameEn: "Sugar", baseUom: "g", systemQty: 3, countedQty: 5, varianceQty: 2 },
];
const noop = async () => {};
/** React pads adjacent text nodes with comment markers; they are not what the operator sees. */
const visible = (html: string) => html.replace(/<!-- -->/g, "");

describe("stock count sheet screen", () => {
  it("shows each item's system quantity, the saved count in an editable text field, and the variance", () => {
    const html = visible(renderToString(React.createElement(CountSheet, { rows, saveAction: noop, completeAction: noop })));

    expect(html).toContain("Flour");
    // Decimals are typed as text and parsed at submit — never a number input,
    // which swallows a half-typed "7." and rejects Arabic digits outright.
    expect(html).toMatch(/<input[^>]*type="text"[^>]*inputMode="decimal"[^>]*value="7.5"/);
    expect(html).toMatch(/<input[^>]*aria-label="Counted quantity for Eggs"[^>]*value=""/);
    expect(html).toContain("−2.5");
    expect(html).toContain("+2");
    expect(html).toContain("Save progress");
    expect(html).toContain("Complete count");
    expect(html).toContain("2 of 3 items counted");
  });

  it("shows a completed count as a fixed record with no way to edit it", () => {
    const html = visible(renderToString(React.createElement(CountRecord, { rows: rows.slice(1) })));

    expect(html).toContain("Flour");
    expect(html).toContain("7.5");
    expect(html).toContain("−2.5");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("Save progress");
  });
});
