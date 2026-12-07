/**
 * The storefront theme token set — the ONLY shape a theme can take.
 *
 * Pure and client-safe (no database import): the dashboard customizer and the
 * storefront preview bridge parse with the same function the server stores
 * with. Every value is a 6-digit hex colour or one member of a closed list, so
 * nothing a merchant types can reach a stylesheet as anything but a colour.
 */

export const FONT_PAIRINGS = ["grotesk", "editorial", "clean", "friendly"] as const;
export type FontPairingId = (typeof FONT_PAIRINGS)[number];

export const RADII = ["sm", "md", "lg", "xl"] as const;
export type RadiusId = (typeof RADII)[number];

export const DENSITIES = ["compact", "comfortable", "spacious"] as const;
export type DensityId = (typeof DENSITIES)[number];

export const BUTTON_STYLES = ["pill", "rounded", "square"] as const;
export type ButtonStyleId = (typeof BUTTON_STYLES)[number];

/** Preset ids. Each has a definition in presets.ts (a test enforces it). */
export const PRESET_IDS = [
  "classic",
  // menu (restaurant)
  "dark_luxe",
  "warm_bistro",
  "fresh_cafe",
  "street_food",
  // shop (retail, pharmacy, timber)
  "modern_clean",
  "vibrant_market",
  "earthy_minimal",
  "midnight_store",
  "care_clinic",
] as const;
export type PresetId = (typeof PRESET_IDS)[number];

export const COLOR_TOKENS = ["background", "surface", "text", "mutedText", "primary", "accent", "border"] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];

/** A lower-case `#rrggbb`. */
export type Hex = string;

export type ThemeTokens = {
  background: Hex;
  surface: Hex;
  text: Hex;
  mutedText: Hex;
  primary: Hex;
  accent: Hex;
  border: Hex;
  fontPairing: FontPairingId;
  radius: RadiusId;
  density: DensityId;
  buttonStyle: ButtonStyleId;
};

export const THEME_TOKEN_KEYS = [...COLOR_TOKENS, "fontPairing", "radius", "density", "buttonStyle"] as const;
export type ThemeTokenKey = (typeof THEME_TOKEN_KEYS)[number];

/** What is stored per tenant (draft, published, previous). */
export type StoredTheme = { v: 1; preset: PresetId; tokens: ThemeTokens };

/** `#abc` / `#AABBCC` (surrounding whitespace allowed) → `#aabbcc`, else null. */
export function normalizeHex(value: unknown): Hex | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(v)) return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toLowerCase();
  return null;
}

function member<T extends string>(list: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : null;
}

export type ParseResult =
  | { ok: true; tokens: ThemeTokens }
  | { ok: false; errors: Partial<Record<ThemeTokenKey, string>> };

/**
 * Validates untrusted input into a complete token set. Unknown keys are
 * dropped; every invalid or missing key is reported, not just the first.
 */
export function parseThemeTokens(input: unknown): ParseResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, errors: { background: "Theme must be an object" } };
  }
  const raw = input as Record<string, unknown>;
  const errors: Partial<Record<ThemeTokenKey, string>> = {};
  const out: Partial<ThemeTokens> = {};

  for (const key of COLOR_TOKENS) {
    const hex = normalizeHex(Object.hasOwn(raw, key) ? raw[key] : undefined);
    if (hex) out[key] = hex;
    else errors[key] = "Must be a hex colour like #1a2b3c";
  }
  const fontPairing = member(FONT_PAIRINGS, Object.hasOwn(raw, "fontPairing") ? raw.fontPairing : undefined);
  if (fontPairing) out.fontPairing = fontPairing;
  else errors.fontPairing = "Unknown font pairing";
  const radius = member(RADII, Object.hasOwn(raw, "radius") ? raw.radius : undefined);
  if (radius) out.radius = radius;
  else errors.radius = "Unknown corner radius";
  const density = member(DENSITIES, Object.hasOwn(raw, "density") ? raw.density : undefined);
  if (density) out.density = density;
  else errors.density = "Unknown spacing density";
  const buttonStyle = member(BUTTON_STYLES, Object.hasOwn(raw, "buttonStyle") ? raw.buttonStyle : undefined);
  if (buttonStyle) out.buttonStyle = buttonStyle;
  else errors.buttonStyle = "Unknown button style";

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, tokens: out as ThemeTokens };
}

export function isPresetId(value: unknown): value is PresetId {
  return member(PRESET_IDS, value) !== null;
}

/** A stored theme re-validated on read; anything malformed is null (ignored). */
export function parseStoredTheme(value: unknown): StoredTheme | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v.v !== 1 || !isPresetId(v.preset)) return null;
  const parsed = parseThemeTokens(v.tokens);
  return parsed.ok ? { v: 1, preset: v.preset, tokens: parsed.tokens } : null;
}
