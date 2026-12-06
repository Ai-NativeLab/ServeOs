import { localizedText, type Locale } from "@/lib/i18n";

/**
 * The Arabic description to render beneath the English one, or null.
 *
 * Returns null when the two are the same string. That is not a hypothetical:
 * the demo seed used to write `descriptionAr: p.descEn`, so every product in
 * every seeded environment carries English in its Arabic column. The moment
 * the storefront started rendering descriptionAr, those products showed the
 * identical sentence twice — which reads as a bug to a customer and is one.
 *
 * Data alone cannot be relied on to fix it. The column is editable by hand in
 * the dashboard, and pasting the English in while "we will translate it later"
 * is exactly what people do. Two identical lines are never the intent, so the
 * component refuses to draw the second one wherever it comes from.
 *
 * Trimmed before comparing, because a trailing space is not a translation.
 */
export function arabicDescription(
  descriptionEn: string | null | undefined,
  descriptionAr: string | null | undefined,
): string | null {
  const ar = descriptionAr?.trim();
  if (!ar) return null;
  if (ar === descriptionEn?.trim()) return null;
  return ar;
}

export type ProductText = {
  /** The name in the reader's language (falling back to the other one). */
  name: string;
  /** The other language's name, shown beneath — English pages only. */
  secondaryName: string | null;
  description: string | null;
  /** The Arabic description beneath the English one — English pages only. */
  secondaryDescription: string | null;
};

/**
 * What a product card or sheet prints, per language.
 *
 * English pages keep the bilingual treatment they always had: English first,
 * Arabic beneath. Arabic pages lead with Arabic and print NOTHING in English
 * unless the Arabic field is empty — an Arabic-first shopper should not have
 * to read past English to find the dish.
 */
export function productText(
  locale: Locale,
  p: { nameEn: string; nameAr?: string | null; descriptionEn?: string | null; descriptionAr?: string | null },
): ProductText {
  if (locale === "ar") {
    return {
      name: localizedText("ar", p.nameEn, p.nameAr),
      secondaryName: null,
      description: localizedText("ar", p.descriptionEn, p.descriptionAr) || null,
      secondaryDescription: null,
    };
  }
  const name = localizedText("en", p.nameEn, p.nameAr);
  const ar = p.nameAr?.trim() || null;
  return {
    name,
    secondaryName: ar && ar !== name ? ar : null,
    description: p.descriptionEn?.trim() ? p.descriptionEn : null,
    secondaryDescription: arabicDescription(p.descriptionEn, p.descriptionAr),
  };
}

/**
 * A category's section heading. English pages keep the Arabic name as the
 * eyebrow above the English title; Arabic pages show the Arabic name alone
 * (or the English one when no Arabic name was entered).
 */
export function categoryHeading(
  locale: Locale,
  category: { nameEn: string; nameAr?: string | null },
): { eyebrow?: string; title: string } {
  if (locale === "ar") return { title: localizedText("ar", category.nameEn, category.nameAr) };
  return { eyebrow: category.nameAr ?? undefined, title: category.nameEn };
}
