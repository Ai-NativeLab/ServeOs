import { describe, it, expect } from "vitest";
import { isBulkSelectable, bulkSelectableIds } from "./bulk-selection";

describe("bulk selection on the order list", () => {
  const rows = [
    { id: "web-1", channel: "web" as const },
    { id: "till-1", channel: "pos" as const },
    { id: "wa-1", channel: "whatsapp" as const },
  ];

  it("never offers a POS sale for selection", () => {
    expect(isBulkSelectable(rows[1])).toBe(false);
    expect(isBulkSelectable(rows[0])).toBe(true);
    expect(isBulkSelectable(rows[2])).toBe(true);
  });

  it("'select all' takes every row except POS sales", () => {
    expect(bulkSelectableIds(rows)).toEqual(["web-1", "wa-1"]);
  });
});
