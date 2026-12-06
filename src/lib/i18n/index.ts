/**
 * Storefront internationalisation: typed message dictionaries and the lookup
 * helper, usable from server and client components alike (no React, no
 * `next/headers` — see `./server` and `./client` for those bindings).
 *
 * The locale itself is decided once per request by the proxy (shopper cookie,
 * else the tenant's `defaultLocale`) and travels as the `x-locale` header.
 */
import type { Locale } from "@/shared/errors";
import { en } from "./en";
import { ar } from "./ar";

export type { Locale };
export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, string>;

/** `"cart.viewCart"` for the pair `cart.viewCart_one` / `cart.viewCart_other`. */
export type PluralKey = {
  [K in MessageKey]: K extends `${infer Stem}_one` ? Stem : never;
}[MessageKey];

/** The CLDR plural categories. English uses two; Arabic uses all six. */
export type PluralForm = "zero" | "one" | "two" | "few" | "many" | "other";

/**
 * The shape `ar.ts` must have: every non-plural English key, and for every
 * plural stem all six forms — `Intl.PluralRules("ar")` returns each of them
 * for some count, so a missing form is a missing translation.
 */
export type ArabicMessages =
  Record<Exclude<MessageKey, `${PluralKey}_${PluralForm}`>, string>
  & Record<`${PluralKey}_${PluralForm}`, string>;

export type MessageParams = Record<string, string | number>;

const DICTIONARIES: Record<Locale, Record<string, string>> = { en, ar };

/** One per locale: constructing a PluralRules is not free and `tn` runs per card. */
const PLURAL_RULES: Record<Locale, Intl.PluralRules> = {
  en: new Intl.PluralRules("en"),
  ar: new Intl.PluralRules("ar"),
};

/** Narrows a computed string (an API error code, a status) to a dictionary key. */
export function isMessageKey(key: string): key is MessageKey {
  return key in en;
}

export const LOCALES: readonly Locale[] = ["en", "ar"];

/** The shopper's language choice. Readable by the client: the switch sets it. */
export const STOREFRONT_LOCALE_COOKIE = "serveos-locale";

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "ar";
}

export function dirFor(locale: Locale): "rtl" | "ltr" {
  return locale === "ar" ? "rtl" : "ltr";
}

/**
 * The storefront's language for a request: the shopper's own choice when they
 * made one, otherwise the store's default. Arabic is the last resort — it is
 * the platform's first language and the `default_locale` column default, so
 * when the store's own answer is missing it is the likelier right one.
 */
export const FALLBACK_LOCALE: Locale = "ar";

export function resolveStorefrontLocale(
  cookieValue: string | null | undefined,
  tenantDefault: string | null | undefined,
): Locale {
  if (isLocale(cookieValue)) return cookieValue;
  return isLocale(tenantDefault) ? tenantDefault : FALLBACK_LOCALE;
}

/**
 * The text to show for a bilingual field: the reader's language first, the
 * other one when theirs was left empty. Merchants routinely fill one column
 * only, and a blank product name is worse than one in the other language.
 */
export function localizedText(
  locale: Locale,
  english: string | null | undefined,
  arabic: string | null | undefined,
): string {
  const e = english?.trim() ?? "";
  const a = arabic?.trim() ?? "";
  return locale === "ar" ? a || e : e || a;
}

function interpolate(template: string, params?: MessageParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole,
  );
}

/** Latin digits in both languages: prices must match what the merchant typed
 *  into the dashboard, and phone-keyboard entry is Latin in this market. */
const MONEY_LOCALE: Record<Locale, string> = { en: "en", ar: "ar-EG-u-nu-latn" };

export type I18n = {
  locale: Locale;
  dir: "rtl" | "ltr";
  /** Look a message up, filling `{placeholders}`. */
  t: (key: MessageKey, params?: MessageParams) => string;
  /** Plural lookup: picks `<key>_<form>` for the count by the locale's CLDR
   *  plural rules (two forms in English, six in Arabic); `{count}` is filled. */
  tn: (key: PluralKey, count: number, params?: MessageParams) => string;
  /** "EGP 120.00" in English (unchanged); the currency's Arabic name in Arabic. */
  money: (amount: number, currency: string) => string;
  /** A bilingual field in the reader's language — see `localizedText`. */
  text: (english: string | null | undefined, arabic: string | null | undefined) => string;
};

export function createI18n(locale: Locale): I18n {
  const dict = DICTIONARIES[locale];
  const t: I18n["t"] = (key, params) => interpolate(dict[key], params);
  return {
    locale,
    dir: dirFor(locale),
    t,
    tn: (key, count, params) => {
      const form = PLURAL_RULES[locale].select(count);
      const template = dict[`${key}_${form}`] ?? dict[`${key}_other`];
      return interpolate(template, { count, ...params });
    },
    money: (amount, currency) =>
      new Intl.NumberFormat(MONEY_LOCALE[locale], {
        style: "currency",
        currency,
        currencyDisplay: locale === "ar" ? "symbol" : "code",
      }).format(amount),
    text: (english, arabic) => localizedText(locale, english, arabic),
  };
}
