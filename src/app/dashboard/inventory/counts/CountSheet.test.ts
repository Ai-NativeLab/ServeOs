import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import type { CountSheetRow, CountTotals } from "@/server/inventory/read";
import { CountSheet } from "./CountSheet";
import { CountRecord } from "./CountRecord";

const at = new Date("2026-12-01T09:00:00Z");
const line = { snapshotAt: at, version: 1, movementQty: 0, acknowledgedMovementQty: null, needsReview: false };
const rows: CountSheetRow[] = [
  { ...line, itemId: "a", nameEn: "Eggs", baseUom: "each", systemQty: 4, countedQty: null, varianceQty: null },
  { ...line, itemId: "b", nameEn: "Flour", baseUom: "g", systemQty: 10, countedQty: 7.5, varianceQty: -2.5 },
  { ...line, itemId: "c", nameEn: "Sugar", baseUom: "g", systemQty: 3, countedQty: 5, varianceQty: 2 },
];
const totals: CountTotals = {
  lines: 3, counted: 2, needsReview: 0, over: 1, under: 1, overValue: 0, underValue: 0, uncostedVarianceLines: 2, newItems: 0,
};
const noop = async () => {};
const sheet = (over: Partial<React.ComponentProps<typeof CountSheet>> = {}) => React.createElement(CountSheet, {
  rows, totals, page: 1, pageSize: 50, totalRows: 3, filter: "all", query: "", currency: "EGP",
  saveAction: noop, reviewAction: async () => ({ review: { revision: 1, totals } }), completeAction: noop,
  recountAction: noop, addNewItemsAction: noop, cancelAction: noop, onNavigate: () => {},
  ...over,
});
/** React pads adjacent text nodes with comment markers; they are not what the operator sees. */
const visible = (html: string) => html.replace(/<!-- -->/g, "");

describe("stock count sheet screen", () => {
  it("shows each item's system quantity, the saved count in an editable text field, and the variance", () => {
    const html = visible(renderToString(sheet()));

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

  it("asks for whole numbers on an item counted in whole units", () => {
    const html = visible(renderToString(sheet()));

    expect(html).toMatch(/<input[^>]*inputMode="numeric"[^>]*aria-label="Counted quantity for Eggs"/);
    expect(html).toMatch(/<input[^>]*inputMode="decimal"[^>]*aria-label="Counted quantity for Flour"/);
  });

  it("flags a counted line whose stock moved since its snapshot, offering a recount or an acknowledgement", () => {
    const moved: CountSheetRow[] = [
      { ...rows[0], movementQty: 2 }, // not counted yet: shown, but nothing to acknowledge
      { ...rows[1], movementQty: -3, needsReview: true },
      { ...rows[2], movementQty: 1, acknowledgedMovementQty: 1 },
    ];
    const html = visible(renderToString(sheet({ rows: moved, totals: { ...totals, needsReview: 1 } })));

    expect(html).toContain("1 counted item has stock movement to review");
    expect(html).toContain('aria-label="Recount Flour"');
    expect(html).toContain('aria-label="Acknowledge the movement of −3 for Flour"');
    expect(html).toContain('aria-label="Recount Eggs"');
    expect(html).not.toContain("for Eggs\" type=\"checkbox\"");
    expect(html).not.toContain("Acknowledge the movement of +2 for Eggs");
    expect(html).toContain("Movement of +1 acknowledged");
  });

  it("pages a long sheet, counting progress over the whole count rather than the page on screen", () => {
    const html = visible(renderToString(sheet({
      page: 2, pageSize: 50, totalRows: 120, totals: { ...totals, lines: 120, counted: 37 },
    })));

    expect(html).toContain("37 of 120 items counted");
    expect(html).toContain("Page 2 of 3");
    expect(html).toContain("Previous");
    expect(html).toContain("Next");
  });

  it("has a search box for finding an item on a sheet too long for one page, showing what is being searched for", () => {
    const html = visible(renderToString(sheet({ query: "flo", rows: [rows[1]], totalRows: 1 })));

    expect(html).toMatch(/<input[^>]*aria-label="Find an item"[^>]*value="flo"/);
    expect(html).toContain("Search");
    expect(html).toContain("Clear");
    expect(html).toContain("1 item matches");
  });

  it("offers items created since the count started, a way to cancel, and says how variances reach the lots", () => {
    const html = visible(renderToString(sheet({ totals: { ...totals, newItems: 2 } })));

    expect(html).toContain("2 items were created since this count started");
    expect(html).toContain("Add them to the count");
    expect(html).toContain("Cancel count");
    expect(html).toContain("How counting works");
    expect(html).toContain("COUNT-SURPLUS");
    expect(html).toMatch(/shortage is taken from the earliest lots first[^.]*expired/);
  });

  it("shows a completed count as a fixed record with no way to edit it", () => {
    const html = visible(renderToString(React.createElement(CountRecord, {
      rows: [rows[1], { ...rows[2], movementQty: -1, acknowledgedMovementQty: -1 }],
    })));

    expect(html).toContain("Flour");
    expect(html).toContain("7.5");
    expect(html).toContain("−2.5");
    // Movement the count was completed over stays on the record.
    expect(html).toContain("Moved during count");
    expect(html).toContain("−1");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("Save progress");
  });
});
