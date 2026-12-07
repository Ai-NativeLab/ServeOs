"use client";
import { Languages } from "lucide-react";
import { useI18n } from "@/lib/i18n/client";
import { STOREFRONT_LOCALE_COOKIE, type Locale } from "@/lib/i18n";

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/** The `document.cookie` assignment that records a shopper's language choice. */
export function localeCookie(locale: Locale, secure: boolean): string {
  // Same attributes the proxy uses when it first records the store's default,
  // so the shopper's choice replaces that cookie instead of sitting beside it.
  return `${STOREFRONT_LOCALE_COOKIE}=${locale}; path=/; max-age=${ONE_YEAR_SECONDS}; samesite=lax${secure ? "; secure" : ""}`;
}

/**
 * Switches the storefront between Arabic and English.
 *
 * It writes the shopper cookie the proxy reads and then reloads: `lang` and
 * `dir` live on <html>, which the root layout renders from the proxy's
 * `x-locale` — a full navigation is what guarantees the document direction,
 * the fonts and every server-rendered string flip together.
 *
 * The label is the OTHER language's own name ("العربية" on an English page),
 * so a shopper who cannot read the current language can still find it.
 */
export function LanguageSwitch({ className = "" }: { className?: string }) {
  const { locale, t } = useI18n();
  const next: Locale = locale === "ar" ? "en" : "ar";
  return (
    <button
      type="button"
      lang={next}
      aria-label={t("lang.switchAria")}
      onClick={() => {
        document.cookie = localeCookie(next, window.location.protocol === "https:");
        // G2: a `?lang=` in the address (a crawler-facing alternate) would
        // outrank the new cookie, so it is dropped rather than reloaded.
        const url = new URL(window.location.href);
        if (url.searchParams.has("lang")) {
          url.searchParams.delete("lang");
          window.location.replace(url.toString());
        } else {
          window.location.reload();
        }
      }}
      className={`inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-card/90 px-3 py-1.5 text-xs font-semibold text-ink shadow-sm backdrop-blur transition-colors hover:border-primary-ink ${className}`}
    >
      <Languages className="size-3.5" strokeWidth={1.75} aria-hidden />
      {t("lang.switchLabel")}
    </button>
  );
}
