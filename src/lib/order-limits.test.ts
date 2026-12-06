import { describe, it, expect } from "vitest";
import { truncateText } from "./order-limits";

/**
 * #177 review — where an over-long value is CUT rather than refused (a sale
 * replayed from an offline till; a WhatsApp profile name), the cut must not
 * split a character. `String.slice` counts UTF-16 units, and an emoji is two:
 * cutting between them leaves an unpaired surrogate, which Postgres stores as
 * U+FFFD and the WhatsApp API refuses outright.
 */
describe("truncateText", () => {
  it("returns a value within the limit untouched", () => {
    expect(truncateText("Ahmed", 120)).toBe("Ahmed");
    expect(truncateText("أحمد 😀", 7)).toBe("أحمد 😀"); // 4 letters + space + a 2-unit emoji
  });

  it("cuts to the limit", () => {
    expect(truncateText("x".repeat(500), 120)).toBe("x".repeat(120));
  });

  it("never splits an emoji: one that straddles the limit is dropped whole", () => {
    const cut = truncateText(`${"x".repeat(119)}😀tail`, 120);
    expect(cut).toBe("x".repeat(119));
    expect(cut.isWellFormed()).toBe(true);
  });

  it("keeps an emoji that fits exactly", () => {
    expect(truncateText(`${"x".repeat(118)}😀tail`, 120)).toBe(`${"x".repeat(118)}😀`);
  });

  it("stays well-formed and within the limit for a string of nothing but emoji", () => {
    for (const max of [1, 2, 3, 119, 120]) {
      const cut = truncateText("😀".repeat(200), max);
      expect(cut.length).toBeLessThanOrEqual(max);
      expect(cut.isWellFormed()).toBe(true);
    }
    expect(truncateText("😀".repeat(200), 1)).toBe("");
  });
});
