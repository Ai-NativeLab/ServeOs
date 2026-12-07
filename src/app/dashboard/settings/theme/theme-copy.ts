/** Dashboard copy for the theme customizer (English, like the rest of the dashboard). */
import type { ThemeCorrection } from "@/server/themes/compile";
import { THEME_TOKEN_KEYS, type ColorToken, type PresetId, type ThemeTokens, type FontPairingId, type RadiusId, type DensityId, type ButtonStyleId } from "@/server/themes/tokens";

export const COLOR_LABELS: Record<ColorToken, { label: string; hint: string }> = {
  background: { label: "Page background", hint: "Behind everything" },
  surface: { label: "Cards & sheets", hint: "Product cards, the cart, pop-ups" },
  text: { label: "Text", hint: "Body copy and prices" },
  mutedText: { label: "Secondary text", hint: "Descriptions and hints" },
  primary: { label: "Brand colour", hint: "Buttons, badges, the cart bar" },
  accent: { label: "Highlight", hint: "Soft badges and selected states" },
  border: { label: "Borders", hint: "Hairlines between things" },
};

export const FONT_LABELS: Record<FontPairingId, string> = {
  grotesk: "Grotesk — Bricolage, Space Grotesk, IBM Plex Arabic",
  editorial: "Editorial — Playfair Display, DM Sans, Noto Naskh Arabic",
  clean: "Clean — DM Sans, Cairo",
  friendly: "Friendly — Rubik, Tajawal",
};
export const RADIUS_LABELS: Record<RadiusId, string> = { sm: "Subtle", md: "Soft", lg: "Rounded", xl: "Round" };
export const DENSITY_LABELS: Record<DensityId, string> = { compact: "Compact", comfortable: "Comfortable", spacious: "Spacious" };
export const BUTTON_LABELS: Record<ButtonStyleId, string> = { pill: "Pill", rounded: "Rounded", square: "Square" };

/** The visible note for an automatic contrast correction. */
export function correctionNote(c: ThemeCorrection): string {
  const ratio = `${c.ratio}:1`;
  switch (c.token) {
    case "text":
      return `Text darkened or lightened to ${c.to} so it reads on your page and card colours (${ratio}).`;
    case "mutedText":
      return `Secondary text adjusted to ${c.to} so it stays readable (${ratio}).`;
    case "primary":
      return `Buttons use ${c.to} instead of ${c.from} so their label is readable (${ratio}).`;
    case "primaryText":
      return `Where your brand colour is text (prices, links, headings) it is shown as ${c.to} (${ratio}).`;
    case "accentText":
      return `Labels on the highlight colour use ${c.to} (${ratio}).`;
  }
}

export type EditorTheme = { preset: PresetId; tokens: ThemeTokens };

export function isDirty(a: EditorTheme, b: EditorTheme): boolean {
  return a.preset !== b.preset || THEME_TOKEN_KEYS.some((k) => a.tokens[k] !== b.tokens[k]);
}
