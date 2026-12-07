import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * next/font ships a family's @font-face CSS with whichever route imports it.
 * Imported from the root layout, the six theme families' CSS reached the
 * dashboard, admin and marketing too; so they live in a module only the
 * storefront's own routes import.
 */
const THEME_FAMILIES = ["Playfair_Display", "DM_Sans", "Noto_Naskh_Arabic", "Cairo", "Tajawal", "Rubik"];

describe("theme font CSS is scoped to storefront routes", () => {
  it("neither the root layout nor the shared fonts module loads a theme family", () => {
    for (const file of ["src/app/layout.tsx", "src/app/fonts.ts"]) {
      const src = readFileSync(file, "utf8");
      for (const family of THEME_FAMILIES) expect(src, `${file} → ${family}`).not.toMatch(new RegExp(`\\b${family}\\b`));
      expect(src, file).not.toMatch(/from ["'][^"']*(theme-fonts|StorefrontThemeFonts)["']/);
    }
  });

  it("the theme fonts module defines every family the compiler can reference", () => {
    const src = readFileSync("src/app/_components/storefront/theme-fonts.ts", "utf8");
    for (const family of THEME_FAMILIES) expect(src).toMatch(new RegExp(`\\b${family}\\(`));
    for (const v of ["--font-playfair", "--font-dm-sans", "--font-naskh", "--font-cairo", "--font-tajawal", "--font-rubik"]) {
      expect(src).toContain(`"${v}"`);
    }
  });

  it("every storefront route renders them, and no other route does", () => {
    for (const file of ["src/app/page.tsx", "src/app/checkout/layout.tsx", "src/app/order/layout.tsx", "src/app/account/layout.tsx"]) {
      expect(readFileSync(file, "utf8"), file).toContain("<StorefrontThemeFonts");
    }
    for (const file of ["src/app/dashboard/layout.tsx"]) {
      expect(readFileSync(file, "utf8"), file).not.toContain("StorefrontThemeFonts");
    }
  });
});
