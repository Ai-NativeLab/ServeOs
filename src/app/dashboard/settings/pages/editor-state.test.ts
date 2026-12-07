import { describe, it, expect } from "vitest";
import {
  moveSection, toggleHidden, removeSection, addSection, updateSettings, addableTypes, moveKeyDelta, describeChange,
  sectionLabel, positionAnnouncement,
} from "./editor-state";
import { defaultDocument, type Section } from "@/server/pages/sections";

const home = defaultDocument("home").sections; // banners, catalog
const faq = { id: "faq001", type: "faq", hidden: false, settings: { headingEn: "Q", headingAr: "", items: [] } } as Section;

describe("section list editing", () => {
  it("moves a section up or down and leaves the ends alone", () => {
    const list = [...home, faq];
    expect(moveSection(list, 2, -1).map((s) => s.type)).toEqual(["banners", "faq", "catalog"]);
    expect(moveSection(list, 0, 1).map((s) => s.type)).toEqual(["catalog", "banners", "faq"]);
    expect(moveSection(list, 0, -1)).toBe(list);
    expect(moveSection(list, 2, 1)).toBe(list);
  });

  it("shows, hides, removes and edits by id without touching the others", () => {
    const list = [...home, faq];
    expect(toggleHidden(list, "faq001")[2].hidden).toBe(true);
    expect(removeSection(list, "faq001").map((s) => s.id)).toEqual(["banners0", "catalog0"]);
    const edited = updateSettings(list, "faq001", { ...faq.settings, headingEn: "Questions" } as Section["settings"]);
    expect((edited[2].settings as { headingEn: string }).headingEn).toBe("Questions");
    expect(edited[0]).toBe(list[0]);
  });

  it("adds a section with default settings at the end", () => {
    const next = addSection(home, "text_image");
    expect(next).toHaveLength(3);
    expect(next[2]).toMatchObject({ type: "text_image", hidden: false, settings: { bodyEn: "", imagePosition: "end" } });
    expect(next[2].id).toMatch(/^[a-z0-9]{6,24}$/);
  });

  it("offers the catalog only on the home page, and only when it is not there", () => {
    expect(addableTypes("home", home)).not.toContain("catalog");
    expect(addableTypes("home", [faq])).toContain("catalog");
    expect(addableTypes("policy", [])).not.toContain("catalog");
    expect(addableTypes("policy", [])).not.toContain("banners");
    expect(addableTypes("home", home)).toContain("video");
    expect(addableTypes("home", home)).not.toContain("order_form");
  });

  it("offers landing blocks on a landing page, one order form and one buy bar", () => {
    const form = { id: "form01", type: "order_form", hidden: false, settings: {} } as unknown as Section;
    expect(addableTypes("landing", [])).toEqual(["gallery_hero", "benefits", "video", "faq", "text_image", "order_form", "buy_bar"]);
    expect(addableTypes("landing", [form])).not.toContain("order_form");
  });
});

describe("keyboard reordering", () => {
  it("Alt+ArrowUp / Alt+ArrowDown move a focused row; anything else does not", () => {
    expect(moveKeyDelta({ key: "ArrowUp", altKey: true })).toBe(-1);
    expect(moveKeyDelta({ key: "ArrowDown", altKey: true })).toBe(1);
    expect(moveKeyDelta({ key: "ArrowDown", altKey: false })).toBeNull();
    expect(moveKeyDelta({ key: "Enter", altKey: true })).toBeNull();
  });

  it("announces the new position for screen readers", () => {
    expect(positionAnnouncement(faq, 1, 3)).toBe("Questions and answers moved to position 2 of 3");
  });
});

describe("labels", () => {
  it("names sections for people, with the merchant's heading when there is one", () => {
    expect(sectionLabel(home[1])).toBe("Full catalog");
    expect(sectionLabel(faq)).toBe("Questions and answers: Q");
  });
  it("describes a publish change in a sentence", () => {
    expect(describeChange({ kind: "moved", id: "x", type: "faq", from: 3, to: 1 })).toBe("Questions and answers moved from position 3 to 1");
    expect(describeChange({ kind: "added", id: "x", type: "video" })).toBe("Video added");
    expect(describeChange({ kind: "title" })).toBe("Page title changed");
  });
});
