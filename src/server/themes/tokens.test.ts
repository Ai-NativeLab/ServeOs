import { describe, it, expect } from "vitest";
import { parseThemeTokens, parseStoredTheme, THEME_TOKEN_KEYS, type ThemeTokens } from "./tokens";

const valid: ThemeTokens = {
  background: "#fbf7f2",
  surface: "#fffdfb",
  text: "#3a332c",
  mutedText: "#6f6358",
  primary: "#f0522b",
  accent: "#fbe3da",
  border: "#ebe6e1",
  fontPairing: "grotesk",
  radius: "md",
  density: "comfortable",
  buttonStyle: "pill",
};

describe("parseThemeTokens", () => {
  it("accepts a complete, valid token set", () => {
    const r = parseThemeTokens(valid);
    expect(r).toEqual({ ok: true, tokens: valid });
  });

  it("normalises colours to lower-case 6-digit hex", () => {
    const r = parseThemeTokens({ ...valid, primary: "#F05", background: " #FBF7F2 " });
    expect(r.ok && r.tokens.primary).toBe("#ff0055");
    expect(r.ok && r.tokens.background).toBe("#fbf7f2");
  });

  it("names every invalid field instead of failing on the first", () => {
    const r = parseThemeTokens({ ...valid, text: "red", radius: "huge", fontPairing: "comic-sans" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(Object.keys(r.errors).sort()).toEqual(["fontPairing", "radius", "text"]);
  });

  it("rejects a missing token", () => {
    const { border: _border, ...rest } = valid;
    void _border;
    const r = parseThemeTokens(rest);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveProperty("border");
  });

  it("drops unknown keys rather than carrying them to the stylesheet", () => {
    const r = parseThemeTokens({ ...valid, "--evil": "url(x)", customCss: "body{}" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.tokens).sort()).toEqual([...THEME_TOKEN_KEYS].sort());
  });

  it.each([
    "#fff;}body{background:url(https://evil)}",
    "red",
    "rgb(0,0,0)",
    "#12345g",
    "#1234567",
    "expression(alert(1))",
    "var(--primary)",
    "#fff\n}",
    "",
  ])("rejects the colour %j", (bad) => {
    expect(parseThemeTokens({ ...valid, primary: bad }).ok).toBe(false);
  });

  it.each([null, undefined, "x", 3, [], { toString: () => "#fff" }])("rejects a non-object or non-string input %#", (bad) => {
    expect(parseThemeTokens(bad).ok).toBe(false);
    expect(parseThemeTokens({ ...valid, accent: bad }).ok).toBe(false);
  });

  it("rejects enum values by exact match only (no prototype keys)", () => {
    expect(parseThemeTokens({ ...valid, radius: "toString" }).ok).toBe(false);
    expect(parseThemeTokens({ ...valid, fontPairing: "__proto__" }).ok).toBe(false);
  });
});

describe("parseStoredTheme", () => {
  it("reads a stored theme and rejects anything else", () => {
    expect(parseStoredTheme({ v: 1, preset: "classic", tokens: valid })).toEqual({ v: 1, preset: "classic", tokens: valid });
    expect(parseStoredTheme({ v: 2, preset: "classic", tokens: valid })).toBeNull();
    expect(parseStoredTheme({ v: 1, preset: "nope", tokens: valid })).toBeNull();
    expect(parseStoredTheme({ v: 1, preset: "classic", tokens: { ...valid, text: "red" } })).toBeNull();
    expect(parseStoredTheme(null)).toBeNull();
    expect(parseStoredTheme("x")).toBeNull();
  });
});
