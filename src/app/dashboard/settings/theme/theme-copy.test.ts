import { describe, it, expect } from "vitest";
import { compileTheme } from "@/server/themes/compile";
import { presetTokens } from "@/server/themes/presets";
import { correctionNote, isDirty } from "./theme-copy";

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
