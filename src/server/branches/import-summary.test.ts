import { describe, it, expect } from "vitest";
import { describeAreaImport } from "./import-summary";

describe("the merchant's import summary", () => {
  it("names the existing areas the import attached to a governorate, and says their prices were kept", () => {
    expect(describeAreaImport({ governorates: 1, areasCreated: 12, areasSkipped: 0, areasMatched: [{ id: "a", nameEn: "Maadi" }, { id: "b", nameEn: "Zamalek" }] }))
      .toBe("Imported 12 areas from 1 governorate. Moved 2 existing areas into their governorate (fee and minimum kept): Maadi, Zamalek.");
  });

  it("is short when nothing was matched or skipped", () => {
    expect(describeAreaImport({ governorates: 2, areasCreated: 1, areasSkipped: 0, areasMatched: [] })).toBe("Imported 1 area from 2 governorates.");
  });

  it("says how many were already there", () => {
    expect(describeAreaImport({ governorates: 1, areasCreated: 0, areasSkipped: 5, areasMatched: [] }))
      .toBe("Imported 0 areas from 1 governorate. 5 already there were left as they are.");
  });
});
