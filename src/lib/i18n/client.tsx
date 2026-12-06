"use client";
import { createContext, useContext, useMemo } from "react";
import { createI18n, type I18n, type Locale } from "./index";

/**
 * English is the context default, so a component rendered outside the
 * provider (a unit test, a dashboard preview) reads exactly as it did before
 * the storefront was translated.
 */
const LocaleContext = createContext<Locale>("en");

/** Mounted once in the root layout with the request's `x-locale`. */
export function LocaleProvider({ locale, children }: { locale: Locale; children?: React.ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

/** `const { t, tn, money, text, locale } = useI18n()` in a client component. */
export function useI18n(): I18n {
  const locale = useLocale();
  return useMemo(() => createI18n(locale), [locale]);
}
