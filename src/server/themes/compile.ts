/**
 * Theme tokens → the storefront's CSS custom properties.
 *
 * Pure and client-safe: the server renders with it (no flash) and the preview
 * bridge re-runs it on unsaved edits. Every emitted value is a lower-case
 * `#rrggbb`, a fixed length literal, or a font stack built from a fixed table —
 * `themeStyleObject` re-checks that grammar before anything reaches a `style`
 * attribute, so a bug upstream fails loudly instead of injecting CSS.
 *
 * Contrast (WCAG AA, 4.5:1) is enforced here by correcting, never refusing:
 * each change is returned as a `ThemeCorrection` the customizer shows.
 */
import { AA_TEXT, DARK_INK, ensureContrast, isLight, mix, readableFill, WHITE, BLACK } from "./contrast";
import type { ButtonStyleId, DensityId, FontPairingId, Hex, RadiusId, ThemeTokens } from "./tokens";

export const THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--primary-ink",
  "--ring",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--input",
  "--ink",
  "--radius",
  "--spacing",
  "--sf-button-radius",
  "--sf-badge-soft-fg",
  "--sf-font-sans",
  "--sf-font-display",
  "--sf-font-display-rtl",
  "--sf-font-arabic",
] as const;
export type ThemeVariable = (typeof THEME_VARIABLES)[number];

export type CorrectedToken = "text" | "mutedText" | "primary" | "primaryText" | "accentText";

export type ThemeCorrection = {
  token: CorrectedToken;
  /** The colour the theme asked for. */
  from: Hex;
  /** The colour the storefront uses instead. */
  to: Hex;
  /** The contrast ratio reached (≥ 4.5 unless the surfaces make it impossible). */
  ratio: number;
};

export type CompiledTheme = {
  vars: Record<ThemeVariable, string>;
  colorScheme: "light" | "dark";
  corrections: ThemeCorrection[];
};

type FontFaces = { display: string; body: string; arabic: string };

/**
 * The curated pairings. `grotesk` is today's storefront type exactly; the
 * other families are loaded by `src/app/fonts.ts` with `preload: false` and
 * their variables exist only on the storefront surface.
 */
export const FONT_FACES: Record<FontPairingId, FontFaces> = {
  grotesk: { display: "var(--font-bricolage)", body: "var(--font-space-grotesk)", arabic: "var(--font-plex-arabic)" },
  editorial: { display: "var(--font-playfair)", body: "var(--font-dm-sans)", arabic: "var(--font-naskh)" },
  clean: { display: "var(--font-dm-sans)", body: "var(--font-dm-sans)", arabic: "var(--font-cairo)" },
  friendly: { display: "var(--font-nunito)", body: "var(--font-nunito)", arabic: "var(--font-tajawal)" },
};

const RADIUS: Record<RadiusId, string> = { sm: "0.375rem", md: "0.75rem", lg: "1rem", xl: "1.25rem" };
/** Tailwind's spacing unit: every p-/m-/gap-/size- utility is a multiple of it. */
const SPACING: Record<DensityId, string> = { compact: "0.225rem", comfortable: "0.25rem", spacious: "0.275rem" };
const BUTTON_RADIUS: Record<ButtonStyleId, string> = { pill: "9999px", rounded: "var(--radius)", square: "0.25rem" };

export function compileTheme(t: ThemeTokens): CompiledTheme {
  const corrections: ThemeCorrection[] = [];
  const note = (token: CorrectedToken, from: Hex, r: { color: Hex; ratio: number; changed: boolean }) => {
    if (r.changed) corrections.push({ token, from, to: r.color, ratio: round2(r.ratio) });
    return r.color;
  };
  const surfaces = [t.background, t.surface];
  const light = isLight(t.background);

  const text = note("text", t.text, ensureContrast(t.text, surfaces, AA_TEXT));
  const mutedText = note("mutedText", t.mutedText, ensureContrast(t.mutedText, surfaces, AA_TEXT));
  // Headings: the body colour pushed further from the page.
  const ink = mix(text, light ? BLACK : WHITE, 0.4);

  const fill = readableFill(t.primary, AA_TEXT);
  if (fill.changed) corrections.push({ token: "primary", from: t.primary, to: fill.fill, ratio: round2(fill.ratio) });
  const primaryInk = note("primaryText", t.primary, ensureContrast(t.primary, surfaces, AA_TEXT));
  const badgeSoft = note("accentText", primaryInk, ensureContrast(primaryInk, [t.accent], AA_TEXT));
  const accentForeground = ensureContrast(light ? DARK_INK : ink, [t.accent], AA_TEXT).color;

  const tint = mix(t.background, text, 0.05);
  const faces = FONT_FACES[t.fontPairing];

  const vars: Record<ThemeVariable, string> = {
    "--background": t.background,
    "--foreground": text,
    "--card": t.surface,
    "--card-foreground": text,
    "--popover": t.surface,
    "--popover-foreground": text,
    "--primary": fill.fill,
    "--primary-foreground": fill.label,
    "--primary-ink": primaryInk,
    "--ring": primaryInk,
    "--secondary": tint,
    "--secondary-foreground": ink,
    "--muted": tint,
    "--muted-foreground": mutedText,
    "--accent": t.accent,
    "--accent-foreground": accentForeground,
    "--border": t.border,
    "--input": mix(t.border, text, 0.15),
    "--ink": ink,
    "--radius": RADIUS[t.radius],
    "--spacing": SPACING[t.density],
    "--sf-button-radius": BUTTON_RADIUS[t.buttonStyle],
    "--sf-badge-soft-fg": badgeSoft,
    "--sf-font-sans": `${faces.body}, ${faces.arabic}, ui-sans-serif, system-ui, sans-serif`,
    "--sf-font-display": `${faces.display}, ${faces.body}, ui-sans-serif, sans-serif`,
    "--sf-font-display-rtl": `${faces.display}, ${faces.arabic}, ui-sans-serif, sans-serif`,
    "--sf-font-arabic": faces.arabic,
  };
  return { vars, colorScheme: light ? "light" : "dark", corrections };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const FAMILY = String.raw`(?:var\(--font-[a-z0-9-]+\)|ui-sans-serif|system-ui|sans-serif)`;
const SAFE_VALUE = new RegExp(
  String.raw`^(?:#[0-9a-f]{6}|\d+(?:\.\d+)?(?:rem|px)|var\(--radius\)|${FAMILY}(?:, ${FAMILY})*)$`,
);

/** The grammar every emitted value must match. */
export function isSafeThemeValue(value: string): boolean {
  return SAFE_VALUE.test(value);
}

/**
 * The React `style` object for a compiled theme. Throws on any variable or
 * value outside the grammar — a tampered or buggy map never renders.
 */
export function themeStyleObject(compiled: CompiledTheme): Record<string, string> {
  const allowed = new Set<string>(THEME_VARIABLES);
  const style: Record<string, string> = {};
  for (const [name, value] of Object.entries(compiled.vars)) {
    if (!allowed.has(name) || !isSafeThemeValue(value)) throw new Error(`Unsafe theme value for ${name}`);
    style[name] = value;
  }
  if (compiled.colorScheme !== "light" && compiled.colorScheme !== "dark") throw new Error("Unsafe colour scheme");
  style.colorScheme = compiled.colorScheme;
  return style;
}
