/**
 * URL slugs for products and categories (G2, S1–S2). Pure and client-safe.
 *
 * A slug is lower-case ASCII `[a-z0-9-]`, 1–80 characters, no leading,
 * trailing or doubled hyphen. It is generated once from the English name, or
 * from the Arabic name transliterated when the English one has no Latin
 * letters (merchants sometimes type Arabic in both fields).
 */
export const SLUG_MAX = 80;
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Arabic → Latin, one table, Egyptian-leaning (ج → g) since most stores are in
 * Egypt; readable rather than reversible. Hamza and ain are dropped, as common
 * romanisations of shop names do.
 */
const ARABIC: Record<string, string> = {
  "ا": "a", "أ": "a", "إ": "e", "آ": "a", "ء": "", "ؤ": "o", "ئ": "e",
  "ب": "b", "ت": "t", "ث": "th", "ج": "g", "ح": "h", "خ": "kh",
  "د": "d", "ذ": "z", "ر": "r", "ز": "z", "س": "s", "ش": "sh",
  "ص": "s", "ض": "d", "ط": "t", "ظ": "z", "ع": "", "غ": "gh",
  "ف": "f", "ق": "q", "ك": "k", "ل": "l", "م": "m", "ن": "n",
  "ه": "h", "ة": "a", "و": "w", "ي": "y", "ى": "a", "ﻻ": "la",
  "٠": "0", "١": "1", "٢": "2", "٣": "3", "٤": "4", "٥": "5", "٦": "6", "٧": "7", "٨": "8", "٩": "9",
  "۰": "0", "۱": "1", "۲": "2", "۳": "3", "۴": "4", "۵": "5", "۶": "6", "۷": "7", "۸": "8", "۹": "9",
};

export function transliterateArabic(text: string): string {
  // Strip harakat (diacritics) and tatweel first.
  const bare = text.replace(/[ً-ٰٟـ]/g, "");
  let out = "";
  for (const ch of bare) out += ch in ARABIC ? ARABIC[ch] : ch;
  return out;
}

/** Any text → slug form, or "" when nothing usable is left. */
export function slugify(text: string): string {
  const latin = transliterateArabic(text)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
  return latin
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

/** The slug a new item gets before collision handling. */
export function baseSlug(nameEn: string | null | undefined, nameAr: string | null | undefined, id: string): string {
  const fromEn = /[a-z]/i.test(nameEn ?? "") ? slugify(nameEn ?? "") : "";
  if (fromEn) return fromEn;
  const fromAr = slugify(nameAr ?? "");
  if (fromAr) return fromAr;
  return `item-${id.replace(/-/g, "").slice(0, 8)}`;
}

/** `base`, else `base-2`, `base-3`, … — the first not in `taken`. */
export function uniqueSlug(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function isValidSlug(s: string): boolean {
  return s.length >= 1 && s.length <= SLUG_MAX && SLUG_PATTERN.test(s);
}
