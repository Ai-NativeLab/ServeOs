/**
 * What a storefront actually renders, value by value, and what changes
 * between two renderings. Pure and client-safe.
 *
 * The compiler's `corrections` only say where a theme differs from the
 * tokens it asked for. A merchant cares about something else: what their
 * shoppers will see differently from TODAY. Publishing Classic in the
 * vertical accent, for instance, asks for nothing the compiler corrects, yet
 * flips every button label from white to dark ink (white fails AA on the
 * accent) and nudges headings, secondary text and borders. `lookChanges`
 * names every such difference, labels included, so the customizer can show
 * it before anything goes live.
 */
import { brandStyle, contrastRatio, resolveStorefrontAccent } from "@/lib/brand-color";
import { compileTheme, type ThemeVariable } from "./compile";
import type { ThemeTokens } from "./tokens";

/** Every storefront theme variable and the value it resolves to. */
export type RenderedLook = Record<ThemeVariable, string>;

/**
 * globals.css `:root`, plus the fallbacks the storefront rules declare for
 * the `--sf-*` hooks — what a store without a theme gets for every variable
 * the shell does not override. A test checks these against the stylesheet.
 */
const ROOT: RenderedLook = {
  "--background": "#fbf7f2",
  "--foreground": "#3a332c",
  "--card": "#fffdfb",
  "--card-foreground": "#3a332c",
  "--popover": "#fffdfb",
  "--popover-foreground": "#3a332c",
  "--primary": "#f0522b",
  "--primary-foreground": "#ffffff",
  "--primary-ink": "#f0522b",
  "--ring": "#f0522b",
  "--secondary": "#f4ede4",
  "--secondary-foreground": "#1a0f0a",
  "--muted": "#f4ede4",
  "--muted-foreground": "#948676",
  "--accent": "#fbe3da",
  "--accent-foreground": "#1a0f0a",
  "--border": "rgba(26, 15, 10, 0.09)",
  "--input": "rgba(26, 15, 10, 0.14)",
  "--ink": "#1a0f0a",
  "--radius": "0.75rem",
  // Tailwind's own spacing unit; globals.css does not override it.
  "--spacing": "0.25rem",
  "--sf-button-radius": "9999px",
  "--sf-badge-soft-fg": "#a2331c",
  "--sf-font-sans": "var(--font-space-grotesk), var(--font-plex-arabic), ui-sans-serif, system-ui, sans-serif",
  "--sf-font-display": "var(--font-bricolage), var(--font-space-grotesk), ui-sans-serif, sans-serif",
  "--sf-font-display-rtl": "var(--font-bricolage), var(--font-plex-arabic), ui-sans-serif, sans-serif",
  "--sf-font-arabic": "var(--font-plex-arabic)",
};

/**
 * The storefront as it renders with no published theme: the root tokens
 * with the shell's own pre-theme expression on top (vertical accent, or the
 * merchant colour with its contrast-picked label and readable text shade).
 */
export function originalLook(primaryColor: string | null | undefined, verticalAccent: string): RenderedLook {
  const brand = resolveStorefrontAccent(primaryColor, verticalAccent);
  const shell: Record<string, string> = { "--primary": brand.accent, "--primary-ink": brand.ink, ...brandStyle(brand) };
  const look = { ...ROOT };
  for (const [name, value] of Object.entries(shell)) look[name as ThemeVariable] = value.toLowerCase();
  return look;
}

/** The storefront as it renders with this theme published. */
export function themeLook(tokens: ThemeTokens): RenderedLook {
  return { ...compileTheme(tokens).vars };
}

export type LookAreaId =
  | "page" | "surface" | "text" | "headings" | "mutedText" | "buttons" | "buttonLabels" | "brandText"
  | "focusRing" | "softPanels" | "highlight" | "highlightText" | "softBadges" | "borders" | "inputs"
  | "corners" | "spacing" | "buttonShape" | "fonts";

/**
 * Variables grouped the way a merchant sees them. Variables in one area
 * always carry the same value (or, for fonts, move together), so one change
 * per area is the whole story. A test requires every variable in exactly one.
 */
export const LOOK_AREAS: readonly { id: LookAreaId; variables: readonly ThemeVariable[] }[] = [
  { id: "page", variables: ["--background"] },
  { id: "surface", variables: ["--card", "--popover"] },
  { id: "text", variables: ["--foreground", "--card-foreground", "--popover-foreground"] },
  { id: "headings", variables: ["--ink", "--secondary-foreground"] },
  { id: "mutedText", variables: ["--muted-foreground"] },
  { id: "buttons", variables: ["--primary"] },
  { id: "buttonLabels", variables: ["--primary-foreground"] },
  { id: "brandText", variables: ["--primary-ink"] },
  { id: "focusRing", variables: ["--ring"] },
  { id: "softPanels", variables: ["--secondary", "--muted"] },
  { id: "highlight", variables: ["--accent"] },
  { id: "highlightText", variables: ["--accent-foreground"] },
  { id: "softBadges", variables: ["--sf-badge-soft-fg"] },
  { id: "borders", variables: ["--border"] },
  { id: "inputs", variables: ["--input"] },
  { id: "corners", variables: ["--radius"] },
  { id: "spacing", variables: ["--spacing"] },
  { id: "buttonShape", variables: ["--sf-button-radius"] },
  // Arabic first: every pairing has its own Arabic face, so the reported
  // from/to always names the pairing (the Latin faces are shared by some).
  { id: "fonts", variables: ["--sf-font-arabic", "--sf-font-sans", "--sf-font-display", "--sf-font-display-rtl"] },
];

export type LookChange = {
  area: LookAreaId;
  /** What shoppers see today (a CSS value). */
  from: string;
  /** What they would see. */
  to: string;
  /** For button labels: the label's contrast on its button, before and after. */
  contrast?: { from: number; to: number };
};

const HEX = /^#[0-9a-f]{6}$/;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Every area whose rendered value differs between `from` and `to`, in LOOK_AREAS order. */
export function lookChanges(from: RenderedLook, to: RenderedLook): LookChange[] {
  const changes: LookChange[] = [];
  for (const area of LOOK_AREAS) {
    const differs = area.variables.find((v) => from[v].toLowerCase() !== to[v].toLowerCase());
    if (!differs) continue;
    const change: LookChange = { area: area.id, from: from[differs], to: to[differs] };
    if (area.id === "buttonLabels") {
      const pair = [from["--primary"], from[differs], to["--primary"], to[differs]].map((c) => c.toLowerCase());
      if (pair.every((c) => HEX.test(c))) {
        change.contrast = { from: round2(contrastRatio(pair[0], pair[1])), to: round2(contrastRatio(pair[2], pair[3])) };
      }
    }
    changes.push(change);
  }
  return changes;
}
