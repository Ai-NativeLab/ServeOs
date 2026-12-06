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

export type MessageParams = Record<string, string | number>;

const DICTIONARIES: Record<Locale, Messages> = { en, ar };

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
 * made one, otherwise the store's default. English is the last resort — it is
 * what every storefront rendered before the default was honoured.
 */
export function resolveStorefrontLocale(
  cookieValue: string | null | undefined,
  tenantDefault: string | null | undefined,
): Locale {
  if (isLocale(cookieValue)) return cookieValue;
  return isLocale(tenantDefault) ? tenantDefault : "en";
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
  /** Plural lookup: picks `<key>_one` or `<key>_other`; `{count}` is filled. */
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
    tn: (key, count, params) =>
      t(`${key}_${count === 1 ? "one" : "other"}` as MessageKey, { count, ...params }),
    money: (amount, currency) =>
      new Intl.NumberFormat(MONEY_LOCALE[locale], {
        style: "currency",
        currency,
        currencyDisplay: locale === "ar" ? "symbol" : "code",
      }).format(amount),
    text: (english, arabic) => localizedText(locale, english, arabic),
  };
}
