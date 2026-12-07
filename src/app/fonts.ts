import { Bricolage_Grotesque, Space_Grotesk, JetBrains_Mono, IBM_Plex_Sans_Arabic, Playfair_Display, DM_Sans, Noto_Naskh_Arabic, Cairo, Tajawal, Rubik } from "next/font/google";

export const bricolage = Bricolage_Grotesque({
  subsets: ["latin"],
  weight: ["600", "700", "800"],
  variable: "--font-bricolage",
  display: "swap",
});

export const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-space-grotesk",
  display: "swap",
});

export const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-jetbrains",
  display: "swap",
});

export const plexArabic = IBM_Plex_Sans_Arabic({
  subsets: ["arabic"],
  weight: ["400", "600", "700"],
  variable: "--font-plex-arabic",
  display: "swap",
});

/*
 * Storefront theme fonts (#196). `preload: false`: the @font-face rules ship,
 * but a browser fetches a file only when a published theme actually uses the
 * family — and their variables are put on <html> only on the storefront
 * surface (`THEME_FONT_VARIABLES`), so dashboard, admin and marketing never
 * reference them. `display: swap` with next/font's metric-adjusted fallback
 * keeps the swap from shifting layout. The families are fixed here; a theme
 * can only choose among the pairings in src/server/themes/compile.ts.
 */
export const playfair = Playfair_Display({
  subsets: ["latin"],
  weight: ["600", "700", "800"],
  variable: "--font-playfair",
  display: "swap",
  preload: false,
});

export const dmSans = DM_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  variable: "--font-dm-sans",
  display: "swap",
  preload: false,
});

// Rubik, not Nunito: Turbopack's next/font loader fails on Nunito's CSS
// ("next/font/google queries have exactly one entry") and takes every other
// font down with it.
export const rubik = Rubik({
  subsets: ["latin"],
  weight: ["400", "500", "700", "800"],
  variable: "--font-rubik",
  display: "swap",
  preload: false,
});

export const naskhArabic = Noto_Naskh_Arabic({
  subsets: ["arabic"],
  weight: ["400", "600", "700"],
  variable: "--font-naskh",
  display: "swap",
  preload: false,
});

export const cairo = Cairo({
  subsets: ["arabic"],
  weight: ["400", "600", "700"],
  variable: "--font-cairo",
  display: "swap",
  preload: false,
});

export const tajawal = Tajawal({
  subsets: ["arabic"],
  weight: ["400", "500", "700"],
  variable: "--font-tajawal",
  display: "swap",
  preload: false,
});

/** Class names defining the theme font variables — storefront <html> only. */
export const THEME_FONT_VARIABLES = [playfair, dmSans, rubik, naskhArabic, cairo, tajawal].map((f) => f.variable).join(" ");
