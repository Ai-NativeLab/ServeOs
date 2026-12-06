import { headers } from "next/headers";
import { createI18n, type I18n, type Locale } from "./index";

/** The locale the proxy declared for this request (`x-locale`); English when
 *  it declared none — every non-storefront, non-marketing surface. */
export async function getRequestLocale(): Promise<Locale> {
  return (await headers()).get("x-locale") === "ar" ? "ar" : "en";
}

/** `const { t, money, text } = await getI18n()` in a server component, action or route. */
export async function getI18n(): Promise<I18n> {
  return createI18n(await getRequestLocale());
}
