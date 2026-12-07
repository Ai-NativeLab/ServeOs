/**
 * Where a theme meets the storefront's `style` attributes. Pure and
 * client-safe (the preview bridge uses `previewStyleFromMessage`).
 */
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { compileTheme, themeStyleObject } from "./compile";
import { parseThemeTokens, type StoredTheme } from "./tokens";

/** The style for a theme, or null — in which case callers keep their legacy expression untouched. */
export function storefrontThemeStyle(theme: StoredTheme | null): Record<string, string> | null {
  return theme ? themeStyleObject(compileTheme(theme.tokens)) : null;
}

/**
 * The root layout's <body> style on the storefront surface, which is what
 * checkout, order status and account pages inherit. Without a published
 * theme it is exactly the pre-theme expression: the merchant colour's
 * variables, or nothing.
 */
export function storefrontBodyStyle(
  primaryColor: string | null | undefined,
  published: StoredTheme | null,
): Record<string, string> | undefined {
  const themed = storefrontThemeStyle(published);
  if (themed) return themed;
  const brand = resolveStorefrontAccent(primaryColor, "");
  return brand.source === "merchant" ? brandStyle(brand) : undefined;
}

/** postMessage types between the customizer (parent) and the preview iframe. */
export const PREVIEW_MESSAGE = "serveos:theme-preview:tokens";
export const PREVIEW_READY = "serveos:theme-preview:ready";
/** The iframe was opened with an expired or unknown preview token. */
export const PREVIEW_EXPIRED = "serveos:theme-preview:expired";

/**
 * The style for an unsaved edit posted into the preview iframe, or null when
 * the message is not from the dashboard origin or does not parse. The tokens
 * are re-validated here — the iframe trusts nothing it is sent.
 */
export function previewStyleFromMessage(data: unknown, origin: string, dashboardOrigins: readonly string[]): Record<string, string> | null {
  if (!dashboardOrigins.includes(origin)) return null;
  if (typeof data !== "object" || data === null) return null;
  const msg = data as { type?: unknown; tokens?: unknown };
  if (msg.type !== PREVIEW_MESSAGE) return null;
  const parsed = parseThemeTokens(msg.tokens);
  return parsed.ok ? themeStyleObject(compileTheme(parsed.tokens)) : null;
}
