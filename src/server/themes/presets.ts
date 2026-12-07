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

  // ── menu (restaurant) ─────────────────────────────────────────────────────
  dark_luxe: {
    id: "dark_luxe",
    name: "Dark Luxe",
    description: "Onyx surfaces, warm gold and a serif display face for evening dining.",
    styles: ["menu", "shop"],
    tokens: {
      background: "#121212",
      surface: "#1e1e1e",
      text: "#f2ede4",
      mutedText: "#a8a196",
      primary: "#d4af37",
      accent: "#2b2516",
      border: "#2f2f2f",
      fontPairing: "editorial",
      radius: "sm",
      density: "spacious",
      buttonStyle: "square",
    },
  },
  warm_bistro: {
    id: "warm_bistro",
    name: "Warm Bistro",
    description: "Linen, terracotta and an editorial serif — a neighbourhood restaurant.",
    styles: ["menu"],
    tokens: {
      background: "#f6efe6",
      surface: "#fffaf3",
      text: "#3b2a20",
      mutedText: "#6e5a4b",
      primary: "#9c3d22",
      accent: "#f6e3d8",
      border: "#e6d8c8",
      fontPairing: "editorial",
      radius: "lg",
      density: "spacious",
      buttonStyle: "rounded",
    },
  },
  fresh_cafe: {
    id: "fresh_cafe",
    name: "Fresh Café",
    description: "Sage green on white with soft, rounded type for cafés and juice bars.",
    styles: ["menu"],
    tokens: {
      background: "#f4f8f4",
      surface: "#ffffff",
      text: "#1f2d24",
      mutedText: "#53665a",
      primary: "#2f7d4f",
      accent: "#ecf6ef",
      border: "#d9e5dc",
      fontPairing: "friendly",
      radius: "xl",
      density: "comfortable",
      buttonStyle: "pill",
    },
  },
  street_food: {
    id: "street_food",
    name: "Street Food",
    description: "Hot red on mustard cream, tight and loud — burgers, shawarma, late-night.",
    styles: ["menu"],
    tokens: {
      background: "#fff8e1",
      surface: "#ffffff",
      text: "#231f20",
      mutedText: "#5f5442",
      primary: "#c8102e",
      accent: "#ffecb3",
      border: "#efdfae",
      fontPairing: "clean",
      radius: "md",
      density: "compact",
      buttonStyle: "pill",
    },
  },

  // ── shop (retail, pharmacy, timber) ───────────────────────────────────────
  modern_clean: {
    id: "modern_clean",
    name: "Modern Clean",
    description: "Slate on cool white with a crisp blue — a tidy general store.",
    styles: ["shop", "menu"],
    tokens: {
      background: "#f8fafc",
      surface: "#ffffff",
      text: "#0f172a",
      mutedText: "#526075",
      primary: "#1d4ed8",
      accent: "#e5edff",
      border: "#e2e8f0",
      fontPairing: "clean",
      radius: "md",
      density: "comfortable",
      buttonStyle: "rounded",
    },
  },
  vibrant_market: {
    id: "vibrant_market",
    name: "Vibrant Market",
    description: "Indigo with an emerald highlight and friendly type — energetic retail.",
    styles: ["shop"],
    tokens: {
      background: "#f5f3ff",
      surface: "#ffffff",
      text: "#1e1b4b",
      mutedText: "#57537f",
      primary: "#4f46e5",
      accent: "#d1fae5",
      border: "#e4e1fb",
      fontPairing: "friendly",
      radius: "lg",
      density: "comfortable",
      buttonStyle: "pill",
    },
  },
  earthy_minimal: {
    id: "earthy_minimal",
    name: "Earthy Minimal",
    description: "Stone and olive, generous space and a quiet serif — crafts, wood, homeware.",
    styles: ["shop"],
    tokens: {
      background: "#f5f3ee",
      surface: "#fdfcf9",
      text: "#2f2e28",
      mutedText: "#615e52",
      primary: "#556228",
      accent: "#e9ebd9",
      border: "#e2dfd4",
      fontPairing: "editorial",
      radius: "sm",
      density: "spacious",
      buttonStyle: "square",
    },
  },
  midnight_store: {
    id: "midnight_store",
    name: "Midnight Store",
    description: "Deep navy with an electric sky-blue — electronics and late-night shopping.",
    styles: ["shop"],
    tokens: {
      background: "#0f172a",
      surface: "#1e293b",
      text: "#e2e8f0",
      mutedText: "#a3b1c6",
      primary: "#38bdf8",
      accent: "#16324a",
      border: "#334155",
      fontPairing: "clean",
      radius: "md",
      density: "compact",
      buttonStyle: "rounded",
    },
  },
  care_clinic: {
    id: "care_clinic",
    name: "Care Clinic",
    description: "Calm teal on clinical white with clear, open type — pharmacies and health.",
    styles: ["shop"],
    tokens: {
      background: "#f3faf9",
      surface: "#ffffff",
      text: "#12302c",
      mutedText: "#4b6662",
      primary: "#0f766e",
      accent: "#d5f2ed",
      border: "#d5e9e6",
      fontPairing: "friendly",
      radius: "xl",
      density: "comfortable",
      buttonStyle: "rounded",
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
