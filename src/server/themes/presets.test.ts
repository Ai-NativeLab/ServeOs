import { describe, it, expect } from "vitest";
import { PRESET_IDS, parseThemeTokens } from "./tokens";
import { PRESETS, presetTokens, themeFromLegacy } from "./presets";
import { VERTICAL_ACCENTS } from "@/server/verticals";

describe("presets", () => {
  it("defines every preset id, each a valid token set", () => {
    expect(Object.keys(PRESETS).sort()).toEqual([...PRESET_IDS].sort());
    for (const id of PRESET_IDS) {
      expect(parseThemeTokens(presetTokens(id, "restaurant")).ok, id).toBe(true);
    }
  });

  it("classic is today's storefront palette with the vertical's accent as the brand colour", () => {
    const t = presetTokens("classic", "pharmacy");
    expect(t).toMatchObject({
      background: "#fbf7f2",
      surface: "#fffdfb",
      text: "#3a332c",
      primary: VERTICAL_ACCENTS.pharmacy.toLowerCase(),
      fontPairing: "grotesk",
      radius: "md",
      density: "comfortable",
      buttonStyle: "pill",
    });
  });
});

describe("themeFromLegacy — primaryColor migrates into the first draft", () => {
  it("carries a merchant-chosen colour into the classic preset", () => {
    expect(themeFromLegacy("#1E3A8A", "restaurant")).toEqual({
      v: 1,
      preset: "classic",
      tokens: { ...presetTokens("classic", "restaurant"), primary: "#1e3a8a" },
    });
  });

  it("uses the vertical accent when the merchant never picked a colour (the column default) or stored junk", () => {
    for (const unset of ["#0F172A", "#0f172a", "", "not-a-colour", null]) {
      expect(themeFromLegacy(unset, "retail").tokens.primary).toBe(VERTICAL_ACCENTS.retail.toLowerCase());
    }
  });
});
