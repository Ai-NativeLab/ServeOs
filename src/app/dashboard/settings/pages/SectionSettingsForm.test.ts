import { describe, it, expect } from "vitest";
import { SECTION_FIELDS } from "./SectionSettingsForm";
import { emptySection, BLOCK_TYPES } from "@/server/pages/sections";

describe("section settings form", () => {
  it("edits exactly the settings each section type has (no field the schema would drop)", () => {
    for (const type of BLOCK_TYPES) {
      const settings = Object.keys(emptySection(type).settings).sort();
      const edited = SECTION_FIELDS[type].flatMap((f) =>
        "base" in f ? [`${f.base}En`, `${f.base}Ar`] : "key" in f ? [f.key] : ["items"]).sort();
      // (benefits and FAQ both edit their list under "items")
      expect(edited, type).toEqual(settings);
    }
  });
});
