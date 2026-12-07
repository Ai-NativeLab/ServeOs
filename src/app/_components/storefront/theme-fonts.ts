import { Playfair_Display, DM_Sans, Noto_Naskh_Arabic, Cairo, Tajawal, Rubik } from "next/font/google";

/*
 * Storefront theme fonts (#196). next/font ships a family's @font-face CSS
 * with the routes whose modules import it, so this module is imported only
 * through <StorefrontThemeFonts> on the storefront's own routes (the home
 * page, checkout, order status, account) — the dashboard, admin and marketing
 * never receive these rules. `preload: false`: a browser fetches a file only
 * when the store's theme actually uses the family. `display: swap` with
 * next/font's metric-adjusted fallback keeps the swap from shifting layout.
 * The families are fixed here; a theme can only choose among the pairings in
 * src/server/themes/compile.ts, which reference the variables below.
 */
const playfair = Playfair_Display({ subsets: ["latin"], weight: ["600", "700", "800"], display: "swap", preload: false });
const dmSans = DM_Sans({ subsets: ["latin"], weight: ["400", "500", "700"], display: "swap", preload: false });
// Rubik, not Nunito: Turbopack's next/font loader fails on Nunito's CSS
// ("next/font/google queries have exactly one entry") and takes every other
// font down with it.
const rubik = Rubik({ subsets: ["latin"], weight: ["400", "500", "700", "800"], display: "swap", preload: false });
const naskhArabic = Noto_Naskh_Arabic({ subsets: ["arabic"], weight: ["400", "600", "700"], display: "swap", preload: false });
const cairo = Cairo({ subsets: ["arabic"], weight: ["400", "600", "700"], display: "swap", preload: false });
const tajawal = Tajawal({ subsets: ["arabic"], weight: ["400", "500", "700"], display: "swap", preload: false });

/** The CSS variable each compiled theme references → the family next/font generated for it. */
export const THEME_FONT_FAMILIES: readonly (readonly [string, string])[] = [
  ["--font-playfair", playfair.style.fontFamily],
  ["--font-dm-sans", dmSans.style.fontFamily],
  ["--font-rubik", rubik.style.fontFamily],
  ["--font-naskh", naskhArabic.style.fontFamily],
  ["--font-cairo", cairo.style.fontFamily],
  ["--font-tajawal", tajawal.style.fontFamily],
];
