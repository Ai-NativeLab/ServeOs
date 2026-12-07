import { describe, it, expect } from "vitest";
import { customizedTokens, requiresCustomTheme, FREE_TOKENS } from "./gating";
import { presetTokens } from "./presets";
import type { StoredTheme } from "./tokens";

const preset = (id: StoredTheme["preset"], over: Partial<StoredTheme["tokens"]> = {}): StoredTheme =>
  ({ v: 1, preset: id, tokens: { ...presetTokens(id, "restaurant"), ...over } });

describe("plan gating rule", () => {
  it("a preset as designed needs no plan feature", () => {
    expect(customizedTokens(preset("dark_luxe"), "restaurant")).toEqual([]);
    expect(requiresCustomTheme(preset("dark_luxe"), "restaurant")).toBe(false);
  });

  it("the brand colour is free on every plan (it already was, in Business Profile)", () => {
    expect(FREE_TOKENS).toEqual(["primary"]);
    expect(requiresCustomTheme(preset("classic", { primary: "#1e3a8a" }), "restaurant")).toBe(false);
  });

  it("any other token that differs from its preset is a custom edit", () => {
    const t = preset("warm_bistro", { background: "#000000", radius: "xl", fontPairing: "clean", primary: "#123456" });
    expect(customizedTokens(t, "restaurant").sort()).toEqual(["background", "fontPairing", "radius"]);
    expect(requiresCustomTheme(t, "restaurant")).toBe(true);
  });

  it("compares against the preset as it resolves for THIS store's vertical", () => {
    // classic's primary is the vertical accent: a pharmacy's teal is not a custom edit.
    expect(requiresCustomTheme({ v: 1, preset: "classic", tokens: presetTokens("classic", "pharmacy") }, "pharmacy")).toBe(false);
  });
});
