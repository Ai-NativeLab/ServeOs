import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { EXCEPTION_LABELS } from "./labels";

/** Every exception type a layer can raise has a plain-language label on the page. */
describe("reconciliation exception labels", () => {
  it("cover every type the layers emit", () => {
    const emitted = new Set<string>();
    for (const file of ["order-tender", "cash-drawer", "settlement"]) {
      const src = readFileSync(`src/server/reconciliation/${file}.ts`, "utf8");
      for (const line of src.split("\n")) {
        if (!/type: |tenderDuplicate\(/.test(line)) continue;
        for (const m of line.matchAll(/"([a-z]+(?:_[a-z]+)+)"/g)) emitted.add(m[1]);
      }
    }
    // Strings on those lines that are not exception types.
    for (const notAType of ["order_tender", "cash_drawer", "in_person", "fully_paid", "below_deposit", "refunded_but_held"]) emitted.delete(notAType);
    expect(emitted.size).toBeGreaterThan(20);
    expect([...emitted].filter((t) => !(t in EXCEPTION_LABELS))).toEqual([]);
  });
});
