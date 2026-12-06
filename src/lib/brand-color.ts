/**
 * The merchant's brand colour, as it reaches the storefront.
 *
 * `tenants.primary_color` is free text saved from the dashboard and is written
 * into a `style` attribute as a CSS custom property, so it is parsed here
 * rather than trusted: only a hex colour comes out, anything else falls back.
 */

/** The `tenants.primary_color` column default — "the merchant never picked one". */
export const DEFAULT_PRIMARY_COLOR = "#0F172A";

const WHITE = "#ffffff";
/** `--ink` in globals.css: the storefront's own near-black. */
const INK = "#1a0f0a";

/** Normalises `#abc` / `#AABBCC` to a 6-digit hex (case preserved), or null. */
export function parseHexColor(value: string | null | undefined): string | null {
  const v = value?.trim() ?? "";
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v;
  if (/^#[0-9a-fA-F]{3}$/.test(v)) {
    return `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`.toLowerCase();
  }
  return null;
}

/** WCAG 2.x relative luminance of a 6-digit hex colour. */
function luminance(hex: string): number {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** WCAG contrast ratio (1–21) between two 6-digit hex colours. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** White or ink — whichever reads better on `background`. */
export function readableForeground(background: string): string {
  return contrastRatio(background, WHITE) >= contrastRatio(background, INK) ? WHITE : INK;
}

/** `--background` in globals.css: what brand-coloured text and rings are drawn on. */
export const STOREFRONT_BACKGROUND = "#fbf7f2";
/** WCAG AA for body text. One shade serves text and focus rings (which need 3:1). */
export const INK_MIN_CONTRAST = 4.5;

function mixWithBlack(hex: string, amount: number): string {
  const channel = (i: number) =>
    Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - amount)).toString(16).padStart(2, "0");
  return `#${channel(1)}${channel(3)}${channel(5)}`;
}

/**
 * The shade of `color` to use where it is drawn AS TEXT or as a focus ring on
 * the page background: the colour itself when it already reads there,
 * otherwise the lightest darkening of it that does. Darkening scales all three
 * channels together, so a pale yellow becomes a dark yellow, not a grey.
 *
 * Filled surfaces (buttons, the cart bar) keep the raw colour — a white brand
 * is a legitimate white button with dark text on it; it is only as text on a
 * near-white page that it disappears.
 */
export function accessibleInk(
  color: string,
  background: string = STOREFRONT_BACKGROUND,
  minContrast: number = INK_MIN_CONTRAST,
): string {
  if (contrastRatio(color, background) >= minContrast) return color;
  // Contrast against a light background rises monotonically as the colour
  // darkens, so the smallest sufficient amount is a binary search away.
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) / 2;
    if (contrastRatio(mixWithBlack(color, mid), background) >= minContrast) hi = mid;
    else lo = mid;
  }
  return mixWithBlack(color, hi);
}

export type StorefrontAccent = {
  /** Filled surfaces: buttons, badges, the cart bar. */
  accent: string;
  /** Null on the vertical fallback: the theme's own --primary-foreground stays. */
  foreground: string | null;
  /** Brand-coloured text, borders and focus rings on the page background. */
  ink: string;
  source: "merchant" | "vertical";
};

/**
 * The colour a storefront renders in: the merchant's, when they chose one,
 * with a foreground picked by contrast and a readable shade for text;
 * otherwise the vertical's accent, exactly as before (its text shade is the
 * accent itself — the built-in palettes are not re-tinted here).
 */
export function resolveStorefrontAccent(
  primaryColor: string | null | undefined,
  verticalAccent: string,
): StorefrontAccent {
  const parsed = parseHexColor(primaryColor);
  if (!parsed || parsed.toLowerCase() === DEFAULT_PRIMARY_COLOR.toLowerCase()) {
    return { accent: verticalAccent, foreground: null, ink: verticalAccent, source: "vertical" };
  }
  return { accent: parsed, foreground: readableForeground(parsed), ink: accessibleInk(parsed), source: "merchant" };
}

/**
 * The CSS custom properties that carry a merchant colour. Empty on the
 * vertical fallback, where the theme's tokens stay. `--primary` is the raw
 * colour (fills); `--primary-ink` and `--ring` are the readable shade (text,
 * borders, focus rings).
 */
export function brandStyle(brand: StorefrontAccent): Record<string, string> {
  if (brand.source !== "merchant" || !brand.foreground) return {};
  return {
    "--primary": brand.accent,
    "--primary-foreground": brand.foreground,
    "--primary-ink": brand.ink,
    "--ring": brand.ink,
  };
}
