import { describe, it, expect } from "vitest";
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
    // Literal values (not re-derived from brand-color.ts), so a change to the
    // legacy expression fails here instead of being followed.
    expect(storefrontBodyStyle("#1E3A8A", null)).toEqual({
      "--primary": "#1E3A8A", "--primary-foreground": "#ffffff", "--primary-ink": "#1E3A8A", "--ring": "#1E3A8A",
    });
    expect(storefrontBodyStyle("#FDE047", null)).toEqual({
      "--primary": "#FDE047", "--primary-foreground": "#1a0f0a", "--primary-ink": "#817224", "--ring": "#817224",
    });
    // The column default and anything unparseable: no body style at all.
    expect(storefrontBodyStyle("#0F172A", null)).toBeUndefined();
    expect(storefrontBodyStyle("garbage", null)).toBeUndefined();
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
