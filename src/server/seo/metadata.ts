import type { Metadata } from "next";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { isOwnStorageUrl } from "@/lib/storage-url";
import { createI18n, type Locale } from "@/lib/i18n";
import { languageAlternates } from "@/lib/seo/urls";
import { SEO_DESCRIPTION_MAX, SEO_TITLE_MAX } from "./slugs";

/**
 * Per-page metadata for a storefront product or category (G2, S7). Pure: the
 * page passes the rows it already read.
 *
 * Overrides: a merchant's `seo_title_*` / `seo_description_*` in the page's
 * language win; otherwise the item's own name and description, and for a
 * product the price leads the description, so a chat preview shows it.
 * The social image is the item's image when it is on our own storage (the
 * store logo's rule), else the store logo under the same rule, else none.
 */

type Bilingual = { en: string | null; ar: string | null };
const pick = (b: Bilingual, locale: Locale) => (locale === "ar" ? b.ar?.trim() || b.en?.trim() : b.en?.trim() || b.ar?.trim()) || null;

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

export function socialImage(candidates: (string | null | undefined)[], storageUrl: string | undefined): string | null {
  for (const c of candidates) {
    const safe = sanitizeHttpUrl(c ?? null);
    if (safe && isOwnStorageUrl(safe, storageUrl)) return safe;
  }
  return null;
}

export type ItemSeoInput = {
  kind: "product" | "category";
  locale: Locale;
  /** The store's default language: `x-default` points at its canonical URL. */
  defaultLocale: Locale;
  origin: string;
  path: string;
  storeName: string;
  storeLogo: string | null;
  name: Bilingual;
  description: Bilingual;
  seoTitle: Bilingual;
  seoDescription: Bilingual;
  image: string | null;
  price?: { amount: number; currency: string };
  storageUrl?: string;
};

export function buildItemMetadata(i: ItemSeoInput): Metadata {
  const name = pick(i.name, i.locale) ?? i.storeName;
  const title = clip(pick(i.seoTitle, i.locale) ?? `${name} · ${i.storeName}`, SEO_TITLE_MAX);
  const priceText = i.price ? createI18n(i.locale).money(i.price.amount, i.price.currency) : null;
  const own = pick(i.seoDescription, i.locale) ?? pick(i.description, i.locale);
  const description = clip(
    [priceText, own ?? (i.locale === "ar" ? `${name} من ${i.storeName}` : `${name} at ${i.storeName}`)].filter(Boolean).join(" — "),
    SEO_DESCRIPTION_MAX,
  );
  const image = socialImage([i.image, i.storeLogo], i.storageUrl ?? process.env.SUPABASE_URL);
  const { canonical, languages } = languageAlternates(i.origin, i.path, i.locale, i.defaultLocale);
  return {
    title,
    description,
    alternates: { canonical, languages },
    openGraph: {
      type: "website",
      title,
      description,
      siteName: i.storeName,
      url: canonical,
      locale: i.locale === "ar" ? "ar_EG" : "en_US",
      ...(image && { images: [{ url: image, alt: name }] }),
    },
    twitter: {
      card: image ? "summary_large_image" : "summary",
      title,
      description,
      ...(image && { images: [image] }),
    },
  };
}

/** The store home: the layout's metadata plus its canonical and language alternates. */
export function buildHomeAlternates(origin: string, locale: Locale, defaultLocale: Locale): Metadata {
  return { alternates: languageAlternates(origin, "/", locale, defaultLocale) };
}
