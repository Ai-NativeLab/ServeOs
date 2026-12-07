/**
 * The plan rule for themes (#196). Pure and client-safe: the customizer locks
 * the same fields the service refuses.
 *
 * - Every plan: any preset, as designed, plus its own brand colour — the
 *   colour was already free on every plan through Business Profile, so gating
 *   it here would take something away.
 * - `custom_theme` (checked through src/server/entitlements only): any other
 *   token that differs from the preset it started from.
 * - Losing the feature: the published theme keeps rendering; it can no longer
 *   be edited, published again or reverted into (see service.ts).
 */
import type { VerticalId } from "@/server/verticals";
import { presetTokens } from "./presets";
import { THEME_TOKEN_KEYS, type StoredTheme, type ThemeTokenKey } from "./tokens";

export const FREE_TOKENS: ThemeTokenKey[] = ["primary"];

/** The tokens of `theme` that differ from its preset (brand colour excluded). */
export function customizedTokens(theme: StoredTheme, vertical: VerticalId): ThemeTokenKey[] {
  const base = presetTokens(theme.preset, vertical);
  return THEME_TOKEN_KEYS.filter((k) => !FREE_TOKENS.includes(k) && theme.tokens[k] !== base[k]);
}

export function requiresCustomTheme(theme: StoredTheme, vertical: VerticalId): boolean {
  return customizedTokens(theme, vertical).length > 0;
}
