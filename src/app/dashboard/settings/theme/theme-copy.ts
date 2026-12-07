/** Dashboard copy for the theme customizer (English, like the rest of the dashboard). */
import { FONT_FACES, type ThemeCorrection } from "@/server/themes/compile";
import { themeLook, type LookAreaId, type LookChange } from "@/server/themes/look";
import { presetTokens } from "@/server/themes/presets";
import {
  BUTTON_STYLES, DENSITIES, FONT_PAIRINGS, RADII, THEME_TOKEN_KEYS,
  type ColorToken, type PresetId, type ThemeTokens, type FontPairingId, type RadiusId, type DensityId, type ButtonStyleId,
} from "@/server/themes/tokens";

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

export const LOOK_AREA_LABELS: Record<LookAreaId, string> = {
  page: "Page background",
  surface: "Cards & pop-ups",
  text: "Text",
  headings: "Headings",
  mutedText: "Secondary text",
  buttons: "Buttons",
  buttonLabels: "Button labels",
  brandText: "Brand colour as text (prices, links)",
  focusRing: "Focus rings",
  softPanels: "Soft panels",
  highlight: "Highlight",
  highlightText: "Text on the highlight",
  softBadges: "Soft badges",
  borders: "Borders",
  inputs: "Input outlines",
  corners: "Corners",
  spacing: "Spacing",
  buttonShape: "Button shape",
  fonts: "Fonts",
};

/** A rendered CSS value in the customizer's own words. */
function describeValue(area: LookAreaId, value: string): string {
  const v = value.toLowerCase();
  const find = <T extends string>(ids: readonly T[], of: (id: T) => string, labels: Record<T, string>) => {
    const id = ids.find((x) => of(x) === v);
    return id ? labels[id] : value;
  };
  switch (area) {
    case "fonts":
      return find(FONT_PAIRINGS, (f) => FONT_FACES[f].arabic, FONT_SHORT_LABELS);
    case "corners":
      return find(RADII, (r) => themeLook({ ...SAMPLE, radius: r })["--radius"], RADIUS_LABELS);
    case "spacing":
      return find(DENSITIES, (d) => themeLook({ ...SAMPLE, density: d })["--spacing"], DENSITY_LABELS);
    case "buttonShape":
      return find(BUTTON_STYLES, (b) => themeLook({ ...SAMPLE, buttonStyle: b })["--sf-button-radius"], BUTTON_LABELS);
    default:
      return v.startsWith("rgba(") ? "a translucent hairline" : v;
  }
}

const FONT_SHORT_LABELS: Record<FontPairingId, string> = { grotesk: "Grotesk", editorial: "Editorial", clean: "Clean", friendly: "Friendly" };
const SAMPLE = presetTokens("classic", "restaurant");

/** One line per thing shoppers will see differently from today. */
export function lookChangeNote(c: LookChange): string {
  const line = `${LOOK_AREA_LABELS[c.area]}: ${describeValue(c.area, c.from)} → ${describeValue(c.area, c.to)}`;
  if (c.area !== "buttonLabels" || !c.contrast) return line;
  const why = c.contrast.from < 4.5
    ? ` — the current label reads at only ${c.contrast.from}:1 on the button (AA needs 4.5:1); the new one reaches ${c.contrast.to}:1.`
    : ` (${c.contrast.from}:1 → ${c.contrast.to}:1 on the button).`;
  return line + why;
}

export type EditorTheme ={ preset: PresetId; tokens: ThemeTokens };

export function isDirty(a: EditorTheme, b: EditorTheme): boolean {
  return a.preset !== b.preset || THEME_TOKEN_KEYS.some((k) => a.tokens[k] !== b.tokens[k]);
}
