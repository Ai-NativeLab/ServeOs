import { describe, it, expect } from "vitest";
import { renderRows, truncateTitle } from "./render";

describe("renderRows", () => {
  it("pages at 9 rows so a 10th slot remains for 'next'", () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ id: `i${i}`, name: `Item ${i}` }));
    const page0 = renderRows(items, 0, "pick", 1);
    expect(page0.rows).toHaveLength(9);
    expect(page0.hasMore).toBe(true);

    const page2 = renderRows(items, 2, "pick", 1);
    expect(page2.rows).toHaveLength(7); // 25 - 18
    expect(page2.hasMore).toBe(false);
  });

  it("embeds the state version in every row id", () => {
    const { rows } = renderRows([{ id: "x", name: "X" }], 0, "pick", 4);
    expect(rows[0].id).toBe("pick:4:x");
  });
});

describe("truncateTitle", () => {
  it("caps at Meta's 24-character row-title limit", () => {
    expect(truncateTitle("Panadol Extra 500mg 24 Tablets")).toHaveLength(24);
  });

  it("leaves a short title untouched", () => {
    expect(truncateTitle("Margherita")).toBe("Margherita");
  });

  // #177 review: the rows the reducer renders are cut too, and a product name
  // or description can end in an emoji just as a customer's name can.
  it("never cuts a title through an emoji", () => {
    const title = truncateTitle(`${"a".repeat(22)}🍕 Family Size`);
    expect(title).toBe(`${"a".repeat(22)}…`);
    expect(title.isWellFormed()).toBe(true);
  });
});

describe("renderRows descriptions", () => {
  it("never cuts a description through an emoji", () => {
    const { rows } = renderRows([{ id: "x", name: "X", description: `${"d".repeat(71)}🍕 extra` }], 0, "pick", 1);
    expect(rows[0].description).toBe("d".repeat(71));
    expect(rows[0].description!.isWellFormed()).toBe(true);
  });
});
