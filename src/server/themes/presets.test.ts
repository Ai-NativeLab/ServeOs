import { describe, it, expect } from "vitest";
import { PRESET_IDS, parseThemeTokens } from "./tokens";
import { PRESETS, presetTokens, presetsFor, themeFromLegacy } from "./presets";
import { compileTheme } from "./compile";
import { VERTICAL_ACCENTS, VERTICAL_IDS } from "@/server/verticals";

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

describe("preset catalogue (#196 item 4)", () => {
  const STYLES = ["menu", "shop"] as const;

  it("offers at least five presets per storefront style, including a dark one", () => {
    for (const style of STYLES) {
      const ids = Object.values(PRESETS).filter((p) => p.styles.includes(style));
      expect(ids.length, style).toBeGreaterThanOrEqual(5);
      expect(ids.some((p) => compileTheme(presetTokens(p.id, "restaurant")).colorScheme === "dark"), style).toBe(true);
    }
  });

  it("every preset except classic meets AA as designed — no automatic corrections", () => {
    for (const id of PRESET_IDS) {
      if (id === "classic") continue;
      for (const vertical of VERTICAL_IDS) {
        expect(compileTheme(presetTokens(id, vertical)).corrections, `${id}/${vertical}`).toEqual([]);
      }
    }
  });

  it("classic's only corrections concern the vertical accent it inherits from today's look", () => {
    for (const vertical of VERTICAL_IDS) {
      for (const c of compileTheme(presetTokens("classic", vertical)).corrections) {
        expect(["primary", "primaryText", "accentText", "mutedText"]).toContain(c.token);
      }
    }
  });

  it("presets look distinct: no two share a background, primary and font pairing", () => {
    const seen = new Set<string>();
    for (const id of PRESET_IDS) {
      const t = presetTokens(id, "restaurant");
      const key = `${t.background}|${t.primary}|${t.fontPairing}`;
      expect(seen.has(key), id).toBe(false);
      seen.add(key);
    }
    // And they use the token range, not one shape repeated.
    const tokens = PRESET_IDS.map((id) => presetTokens(id, "restaurant"));
    for (const key of ["fontPairing", "radius", "density", "buttonStyle"] as const) {
      expect(new Set(tokens.map((t) => t[key])).size, key).toBeGreaterThanOrEqual(3);
    }
  });

  it("has a name and description for each, and lists the store's own style first", () => {
    for (const p of Object.values(PRESETS)) {
      expect(p.name.length).toBeGreaterThan(2);
      expect(p.description.length).toBeGreaterThan(10);
    }
    const shop = presetsFor("pharmacy");
    const firstOther = shop.findIndex((p) => !p.styles.includes("shop"));
    expect(shop.slice(0, firstOther === -1 ? undefined : firstOther).every((p) => p.styles.includes("shop"))).toBe(true);
    expect(presetsFor("restaurant")[0].styles).toContain("menu");
  });

  it("is direction-neutral: every preset renders LTR and RTL font stacks with an Arabic face", () => {
    for (const id of PRESET_IDS) {
      const v = compileTheme(presetTokens(id, "restaurant")).vars;
      expect(v["--sf-font-arabic"]).toMatch(/^var\(--font-(plex-arabic|naskh|cairo|tajawal)\)$/);
      expect(v["--sf-font-display-rtl"]).toContain(v["--sf-font-arabic"]);
      expect(v["--sf-font-sans"]).toContain(v["--sf-font-arabic"]);
    }
  });
});
