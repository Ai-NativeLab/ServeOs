import { describe, it, expect } from "vitest";
import { compileTheme } from "@/server/themes/compile";
import { presetTokens } from "@/server/themes/presets";
import { originalLook, lookChanges, themeLook } from "@/server/themes/look";
import { correctionNote, isDirty, lookChangeNote } from "./theme-copy";

describe("contrast correction notes", () => {
  it("explains every correction the compiler can make, naming the colour used and the ratio", () => {
    const tokens = { ...presetTokens("modern_clean", "retail"), text: "#f8fafc", mutedText: "#ffffff", primary: "#787878", accent: "#1d4ed8" };
    const { corrections } = compileTheme(tokens);
    expect(new Set(corrections.map((c) => c.token))).toEqual(new Set(["text", "mutedText", "primary", "primaryText", "accentText"]));
    for (const c of corrections) {
      const note = correctionNote(c);
      expect(note).toContain(c.to);
      expect(note).toContain(`${c.ratio}:1`);
    }
  });
});

describe("isDirty", () => {
  it("is false for the same preset and tokens, true for any change", () => {
    const a = { preset: "classic" as const, tokens: presetTokens("classic", "restaurant") };
    expect(isDirty(a, { ...a, tokens: { ...a.tokens } })).toBe(false);
    expect(isDirty(a, { ...a, tokens: { ...a.tokens, radius: "xl" } })).toBe(true);
    expect(isDirty(a, { ...a, preset: "dark_luxe" })).toBe(true);
  });
});

describe("look change notes (what shoppers will see differently from today)", () => {
  const today = originalLook(null, "#F0522B");

  it("explains a button-label flip with the colours and both contrast ratios", () => {
    const changes = lookChanges(today, themeLook(presetTokens("classic", "restaurant")));
    const note = lookChangeNote(changes.find((c) => c.area === "buttonLabels")!);
    expect(note).toMatch(/^Button labels: #ffffff → #1a0f0a/);
    expect(note).toContain("only 3.53:1");
    expect(note).toContain("5.33:1");
    expect(note).toContain("4.5:1");
  });

  it("names every area in plain words, and fonts, corners and buttons by their customizer labels", () => {
    const changes = lookChanges(today, themeLook(presetTokens("dark_luxe", "restaurant")));
    const notes = changes.map(lookChangeNote);
    expect(notes).toContain("Fonts: Grotesk → Editorial");
    expect(notes).toContain("Corners: Soft → Subtle");
    expect(notes).toContain("Button shape: Pill → Square");
    expect(notes).toContain("Page background: #fbf7f2 → #121212");
    for (const n of notes) expect(n).not.toMatch(/var\(|undefined/);
  });
});
