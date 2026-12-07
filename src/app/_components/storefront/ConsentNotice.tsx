"use client";
import { useI18n } from "@/lib/i18n/client";
import type { ConsentChoice } from "@/lib/tracking/consent";

/**
 * The small bilingual advertising-consent notice. Shown only while the shopper
 * is undecided AND the store has at least one tag configured — a store with no
 * tags asks nothing.
 */
export function ConsentNotice({ onChoose }: { onChoose: (choice: ConsentChoice) => void }) {
  const { t } = useI18n();
  return (
    <div
      role="region"
      aria-label={t("consent.label")}
      data-testid="consent-notice"
      className="fixed inset-x-3 bottom-3 z-50 mx-auto flex max-w-xl flex-col gap-3 rounded-2xl border border-border bg-background p-4 text-sm text-ink shadow-lg sm:flex-row sm:items-center"
    >
      <p className="flex-1">{t("consent.message")}</p>
      <div className="flex shrink-0 gap-2">
        <button type="button" onClick={() => onChoose("denied")} className="rounded-full border border-border px-4 py-2 font-semibold">
          {t("consent.decline")}
        </button>
        <button type="button" onClick={() => onChoose("granted")} className="rounded-full bg-primary px-4 py-2 font-semibold text-primary-foreground">
          {t("consent.accept")}
        </button>
      </div>
    </div>
  );
}
