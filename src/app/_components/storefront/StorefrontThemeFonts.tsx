import { THEME_FONT_FAMILIES } from "./theme-fonts";

/** next/font's generated family lists: quoted names, commas and spaces only. */
const FAMILY_LIST = /^[\w '",-]+$/;

/**
 * Defines the theme font variables on the document root — only on the
 * routes that render this (the storefront's), which are also the only routes
 * that load the families' @font-face CSS (see ./theme-fonts). On the root,
 * not a wrapper, because <body> resolves the theme's --sf-font-* stacks for
 * checkout, account and the pop-ups rendered into it. React hoists the
 * <style> into <head> and dedupes it by href.
 */
export function StorefrontThemeFonts() {
  const declarations = THEME_FONT_FAMILIES.map(([name, family]) => {
    if (!FAMILY_LIST.test(family)) throw new Error(`Unexpected font family for ${name}`);
    return `${name}:${family};`;
  }).join("");
  return (
    <style href="serveos-storefront-theme-fonts" precedence="default">
      {`:root{${declarations}}`}
    </style>
  );
}
