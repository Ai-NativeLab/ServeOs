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

export type StorefrontAccent = {
  accent: string;
  /** Null on the vertical fallback: the theme's own --primary-foreground stays. */
  foreground: string | null;
  source: "merchant" | "vertical";
};

/**
 * The colour a storefront renders in: the merchant's, when they chose one,
 * with a foreground picked by contrast; otherwise the vertical's accent,
 * exactly as before.
 */
export function resolveStorefrontAccent(
  primaryColor: string | null | undefined,
  verticalAccent: string,
): StorefrontAccent {
  const parsed = parseHexColor(primaryColor);
  if (!parsed || parsed.toLowerCase() === DEFAULT_PRIMARY_COLOR.toLowerCase()) {
    return { accent: verticalAccent, foreground: null, source: "vertical" };
  }
  return { accent: parsed, foreground: readableForeground(parsed), source: "merchant" };
}

/**
 * The CSS custom properties that carry a merchant colour. Empty on the
 * vertical fallback (`foreground` null), where the theme's tokens stay.
 * `--ring` follows the accent so focus rings match the buttons they surround.
 */
export function brandStyle(accent: string, foreground: string | null): Record<string, string> {
  if (!foreground) return {};
  return { "--primary": accent, "--primary-foreground": foreground, "--ring": accent };
}
