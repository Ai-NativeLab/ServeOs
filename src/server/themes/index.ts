/**
 * Storefront themes (#196). The pure modules — tokens, contrast, compile,
 * presets — have no database import and may be used by client components
 * directly (`@/server/themes/compile`, …). This barrel is server-only.
 */
export { storefrontThemes, type StorefrontThemeRow } from "./schema";
export {
  getThemeState, getPublishedTheme, saveThemeDraft, discardThemeDraft, publishTheme,
  revertPublishedTheme, restoreOriginalLook, issueThemePreviewToken, getThemeForPreview, validateThemeDraft,
  PREVIEW_TTL_MS, type ThemeState, type ThemeDraftInput,
} from "./service";
export { InvalidThemeError, NoThemeDraftError, NothingToRevertError, AlreadyOriginalLookError } from "./errors";
export { originalLook, themeLook, lookChanges, LOOK_AREAS, type RenderedLook, type LookChange, type LookAreaId } from "./look";
export {
  parseThemeTokens, parseStoredTheme, normalizeHex, isPresetId, PRESET_IDS, THEME_TOKEN_KEYS, COLOR_TOKENS,
  FONT_PAIRINGS, RADII, DENSITIES, BUTTON_STYLES,
  type ThemeTokens, type StoredTheme, type PresetId, type ThemeTokenKey,
} from "./tokens";
export { compileTheme, themeStyleObject, type CompiledTheme, type ThemeCorrection } from "./compile";
export { PRESETS, presetTokens, presetsFor, themeFromLegacy, styleOf, type PresetDefinition } from "./presets";
