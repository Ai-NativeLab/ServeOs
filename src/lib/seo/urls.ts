import type { Locale } from "@/lib/i18n";

/**
 * Storefront URLs as search engines see them (G2, S1 and S8). Pure.
 *
 * THE SCHEME (S8). The language is not in the path; it is in `?lang=`. Every
 * page's canonical URL is `<path>?lang=<the language it rendered>`, so each
 * language version is its own canonical page. The bare URL (no `?lang=`) is
 * only an entry point — it renders the shopper's cookie language or the
 * store's default and canonicalises to that `?lang=` URL — so it is never
 * listed anywhere. `x-default` points at the store default language's
 * canonical URL. The sitemap lists exactly the canonical URLs: both languages
 * of every page, each with the same three alternates.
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

export type LanguageAlternates = {
  canonical: string;
  languages: Record<"ar" | "en" | "x-default", string>;
};

export function languageAlternates(origin: string, path: string, rendered: Locale, storeDefault: Locale): LanguageAlternates {
  return {
    canonical: withLang(origin, path, rendered),
    languages: { ar: withLang(origin, path, "ar"), en: withLang(origin, path, "en"), "x-default": withLang(origin, path, storeDefault) },
  };
}

/** The sitemap entries for one page: its canonical URL in each language. */
export function sitemapUrls(origin: string, path: string, storeDefault: Locale): { url: string; alternates: { languages: LanguageAlternates["languages"] } }[] {
  return (["ar", "en"] as const).map((locale) => {
    const { canonical, languages } = languageAlternates(origin, path, locale, storeDefault);
    return { url: canonical, alternates: { languages } };
  });
}

/**
 * The query a slug redirect (old slug → current, `?product=<id>` → `/p/<slug>`)
 * carries over: the language, the chosen branch and variant, and the campaign parameters
 * attribution reads. Everything else is dropped.
 */
const KEPT = ["lang", "branch", "variant", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "ttclid", "gclid"] as const;

export function redirectSearch(params: URLSearchParams | Record<string, string | string[] | undefined>): string {
  const get = (k: string): string | null => {
    if (params instanceof URLSearchParams) return params.get(k);
    const v = params[k];
    return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
  };
  const out = new URLSearchParams();
  for (const k of KEPT) {
    const v = get(k);
    if (v === null || v === "" || v.length > 200) continue;
    if (k === "lang" && v !== "ar" && v !== "en") continue;
    out.set(k, v);
  }
  const q = out.toString();
  return q ? `?${q}` : "";
}
