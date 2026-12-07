/**
 * Curated theme presets. Pure and client-safe.
 *
 * `classic` is today's storefront exactly as `globals.css` paints it, with the
 * vertical's accent as the brand colour — the starting point a store's
 * existing `primaryColor` migrates into (`themeFromLegacy`).
 */
import { DEFAULT_PRIMARY_COLOR } from "@/lib/brand-color";
import { getVerticalDescriptor, type VerticalId } from "@/server/verticals";
import { normalizeHex, type PresetId, type StoredTheme, type ThemeTokens } from "./tokens";

/** The storefront template family a preset is designed for. */
export type ThemeStyle = "menu" | "shop";

export type PresetDefinition = {
  id: PresetId;
  name: string;
  description: string;
  styles: ThemeStyle[];
  /** `primary: null` = the vertical's accent. */
  tokens: Omit<ThemeTokens, "primary"> & { primary: string | null };
};

export const PRESETS: Record<PresetId, PresetDefinition> = {
  classic: {
    id: "classic",
    name: "Classic",
    description: "The ServeOS look your store has today: warm paper, clean grotesk type.",
    styles: ["menu", "shop"],
    tokens: {
      background: "#fbf7f2",
      surface: "#fffdfb",
      text: "#3a332c",
      mutedText: "#948676",
      primary: null,
      accent: "#fbe3da",
      // rgba(26, 15, 10, 0.09) over the page.
      border: "#e7e2dd",
      fontPairing: "grotesk",
      radius: "md",
      density: "comfortable",
      buttonStyle: "pill",
    },
  },
};

export function styleOf(vertical: VerticalId): ThemeStyle {
  return getVerticalDescriptor(vertical).storefront.template;
}

/** A preset's full token set for a store of this vertical. */
export function presetTokens(id: PresetId, vertical: VerticalId): ThemeTokens {
  const { primary, ...rest } = PRESETS[id].tokens;
  return { ...rest, primary: (primary ?? getVerticalDescriptor(vertical).accent).toLowerCase() };
}

/** Presets for this store: its own style's first, then the rest. */
export function presetsFor(vertical: VerticalId): PresetDefinition[] {
  const style = styleOf(vertical);
  const all = Object.values(PRESETS);
  return [...all.filter((p) => p.styles.includes(style)), ...all.filter((p) => !p.styles.includes(style))];
}

/**
 * The first draft for a store that has never had a theme: Classic, in the
 * merchant's own colour when they chose one (anything but the column default),
 * otherwise in the vertical accent — i.e. what the store looks like today.
 */
export function themeFromLegacy(primaryColor: string | null | undefined, vertical: VerticalId): StoredTheme {
  const tokens = presetTokens("classic", vertical);
  const chosen = normalizeHex(primaryColor);
  if (chosen && chosen !== DEFAULT_PRIMARY_COLOR.toLowerCase()) tokens.primary = chosen;
  return { v: 1, preset: "classic", tokens };
}
