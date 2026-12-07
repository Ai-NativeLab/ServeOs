import type { Locale } from "@/lib/i18n";

/**
 * Storefront URLs as search engines see them (G2, S1 and S8). Pure.
 *
 * The language is not in the path. A crawler reaches each language with
 * `?lang=ar` / `?lang=en` (honoured by the proxy for that request); the bare
 * URL is `x-default`, resolved by the shopper's cookie or the store default.
 * The canonical is the variant actually rendered.
 */
export const LANG_PARAM = "lang";

/**
 * The origin a storefront request was served on — the store's own host, so a
 * preview deployment's canonical URLs point at itself. https unless the
 * request says otherwise (plain-http local development).
 */
export function requestOrigin(host: string | null, forwardedProto: string | null): string | null {
  if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return null;
  const proto = forwardedProto === "http" || (!forwardedProto && /(^|\.)localhost(:\d+)?$/i.test(host)) ? "http" : "https";
  return `${proto}://${host.toLowerCase()}`;
}

export const productPath = (slug: string) => `/p/${slug}`;
export const categoryPath = (slug: string) => `/c/${slug}`;

export function withLang(origin: string, path: string, locale: Locale): string {
  return `${origin}${path}?${LANG_PARAM}=${locale}`;
}

export function languageAlternates(origin: string, path: string, rendered: Locale): {
  canonical: string;
  languages: Record<"ar" | "en" | "x-default", string>;
} {
  return {
    canonical: withLang(origin, path, rendered),
    languages: { ar: withLang(origin, path, "ar"), en: withLang(origin, path, "en"), "x-default": `${origin}${path}` },
  };
}
