import { describe, it, expect } from "vitest";
import { focusTargetFromMessage, PAGES_PREVIEW_FOCUS } from "./preview";

const dash = ["https://app.serveos.app"];

describe("focusTargetFromMessage (editor → preview iframe)", () => {
  it("returns the section id from the dashboard's focus message", () => {
    expect(focusTargetFromMessage({ type: PAGES_PREVIEW_FOCUS, sectionId: "faq001" }, dash[0], dash)).toBe("faq001");
  });
  it("ignores other origins, other messages and ids that are not section ids", () => {
    expect(focusTargetFromMessage({ type: PAGES_PREVIEW_FOCUS, sectionId: "faq001" }, "https://evil.example", dash)).toBeNull();
    expect(focusTargetFromMessage({ type: "other", sectionId: "faq001" }, dash[0], dash)).toBeNull();
    expect(focusTargetFromMessage({ type: PAGES_PREVIEW_FOCUS, sectionId: '"] , body' }, dash[0], dash)).toBeNull();
    expect(focusTargetFromMessage(null, dash[0], dash)).toBeNull();
  });
});
