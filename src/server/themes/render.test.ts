import { describe, it, expect } from "vitest";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { presetTokens } from "./presets";
import { storefrontBodyStyle, storefrontThemeStyle, previewStyleFromMessage, PREVIEW_MESSAGE } from "./render";
import type { StoredTheme } from "./tokens";

const dark: StoredTheme = {
  v: 1, preset: "classic",
  tokens: { ...presetTokens("classic", "restaurant"), background: "#121212", surface: "#1e1e1e", text: "#f2ede4", mutedText: "#a39e93" },
};

describe("storefrontThemeStyle", () => {
  it("is null without a theme — the template keeps its legacy expression", () => {
    expect(storefrontThemeStyle(null)).toBeNull();
  });

  it("is the compiled variable map for a theme", () => {
    expect(storefrontThemeStyle(dark)).toMatchObject({ "--background": "#121212", "--card": "#1e1e1e", colorScheme: "dark" });
  });
});

describe("storefrontBodyStyle (root layout, every storefront page)", () => {
  it("without a published theme is exactly today's merchant-colour body style", () => {
    for (const color of ["#1E3A8A", "#FDE047", "#0F172A", "garbage"]) {
      const brand = resolveStorefrontAccent(color, "");
      const legacy = brand.source === "merchant" ? brandStyle(brand) : undefined;
      expect(storefrontBodyStyle(color, null)).toEqual(legacy);
    }
  });

  it("with a published theme is the theme, whatever the profile colour says", () => {
    expect(storefrontBodyStyle("#1E3A8A", dark)).toEqual(storefrontThemeStyle(dark));
  });
});

describe("previewStyleFromMessage (the preview iframe's bridge)", () => {
  const origin = "http://app.serveos.localhost:3000";
  const allowed = [origin, "http://localhost:3000"];
  const msg = { type: PREVIEW_MESSAGE, tokens: dark.tokens };

  it("compiles tokens posted by the dashboard origin", () => {
    expect(previewStyleFromMessage(msg, origin, allowed)).toMatchObject({ "--background": "#121212" });
  });

  it("ignores any other origin, message type, or invalid tokens", () => {
    expect(previewStyleFromMessage(msg, "https://evil.example", allowed)).toBeNull();
    expect(previewStyleFromMessage({ ...msg, type: "other" }, origin, allowed)).toBeNull();
    expect(previewStyleFromMessage({ ...msg, tokens: { ...dark.tokens, primary: "red;}body{x" } }, origin, allowed)).toBeNull();
    expect(previewStyleFromMessage("string", origin, allowed)).toBeNull();
    expect(previewStyleFromMessage(null, origin, allowed)).toBeNull();
  });
});
