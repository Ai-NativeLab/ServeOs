/**
 * How a shipping area is compared, so one place is one key however the
 * merchant or shopper spelt it: case- and space-insensitive ("Cairo" and
 * " cairo " are one place), and for Arabic the letter variants people use
 * interchangeably are folded — taa marbuta / haa (ة/ه), the alef forms
 * (أ/إ/آ/ٱ → ا), alef maqsura / yaa (ى/ي) — with diacritics (harakat, tanween,
 * shadda, sukun, dagger alef) and tatweel dropped. Arabic and English names of
 * the same place stay distinct until the structured governorate registry (G4)
 * gives both one code.
 *
 * Pure, and in its own file so ordering can use it without importing the zone
 * service (which imports ordering's `money`).
 */
export function areaKey(area: string): string {
  return area
    .normalize("NFC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[\u0622\u0623\u0625\u0671]/g, "\u0627")
    .replace(/\u0629/g, "\u0647")
    .replace(/\u0649/g, "\u064A")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
}
