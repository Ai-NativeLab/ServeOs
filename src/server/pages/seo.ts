import { storePagePath } from "./sections";

/**
 * Canonical and language alternates for a store page (#238). Pure.
 *
 * On this base the storefront does not put the language in the URL: one
 * address serves the shopper's language (their cookie, else the store's
 * default — `src/proxy.ts`). So a page is its own canonical whichever
 * language it rendered in, and `x-default` (a locale-adaptive page) is the
 * only alternate that is true. When the SEO work (#224) lands its `?lang=`
 * scheme (`@/lib/seo/urls`), switch this to its `languageAlternates` and add
 * published pages to its sitemap.
 */

/** The origin a storefront request was served on, or null for anything but a plain host name. */
export function requestOrigin(host: string | null, forwardedProto: string | null): string | null {
  if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) return null;
  const proto = forwardedProto === "http" || (!forwardedProto && /(^|\.)localhost(:\d+)?$/i.test(host)) ? "http" : "https";
  return `${proto}://${host.toLowerCase()}`;
}

export function storePageAlternates(origin: string, slug: string): { canonical: string; languages: { "x-default": string } } {
  const canonical = `${origin}${storePagePath(slug)}`;
  return { canonical, languages: { "x-default": canonical } };
}
