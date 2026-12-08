import { Phone, MessageCircle } from "lucide-react";
import type { OpeningHours } from "@/server/branches/schema";
import { whatsappChatLink } from "@/lib/whatsapp";
import { storePagePath } from "@/server/pages/sections";
import { localizedText, type I18n, type Locale, type MessageKey } from "@/lib/i18n";

export type FooterLink = { href: string; label: string };

/** Published store pages (#238) as footer links, titled in the reader's language. */
export function footerPageLinks(pages: { slug: string; titleEn: string; titleAr: string }[], locale: Locale): FooterLink[] {
  return pages.map((p) => ({ href: storePagePath(p.slug), label: localizedText(locale, p.titleEn, p.titleAr) || p.slug }));
}

export function StorefrontFooter({
  branch, whatsappNumber, t, pages,
}: {
  branch: { name: string; address: string | null; phone: string | null; openingHours: OpeningHours } | null;
  whatsappNumber: string | null;
  t: I18n["t"];
  /** Published policy and custom pages (#238). Absent or empty = the footer as it always was. */
  pages?: FooterLink[];
}) {
  const links = pages ?? [];
  if (!branch && !whatsappNumber && links.length === 0) return null;
  return (
    <footer className="mt-12 border-t border-border bg-card px-4 py-8 sm:px-6">
      <div className="mx-auto grid max-w-3xl gap-6 sm:grid-cols-3">
        {branch && (
          <div>
            <div className="eyebrow text-muted-foreground">{t("store.findUs")}</div>
            <p className="mt-2 font-sans font-semibold text-ink">{branch.name}</p>
            {branch.address && <p className="mt-1 text-sm text-muted-foreground">{branch.address}</p>}
          </div>
        )}

        {branch && branch.openingHours.length > 0 && (
          <div>
            <div className="eyebrow text-muted-foreground">{t("store.hours")}</div>
            <dl className="mt-2 space-y-1 text-sm">
              {branch.openingHours.map((h) => (
                <div key={h.day} className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">{t(`day.${h.day}` as MessageKey)}</dt>
                  <dd dir="ltr" className="font-mono text-ink">{h.closed ? t("store.dayClosed") : `${h.open}–${h.close}`}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {/* Hoisted out of `branch &&` so a tenant with only a WhatsApp number (no
            resolvable branch) still renders a contact column instead of an empty shell. */}
        {(branch?.phone || whatsappNumber) && (
          <div>
            <div className="eyebrow text-muted-foreground">{t("store.getInTouch")}</div>
            <div className="mt-2 flex flex-col gap-1.5">
              {branch?.phone && (
                <a
                  href={`tel:${branch.phone}`}
                  className="flex items-center gap-1.5 text-sm font-medium text-primary-ink transition-colors hover:text-primary-ink/80"
                >
                  <Phone className="size-3.5 shrink-0" strokeWidth={1.75} />
                  <span dir="ltr">{branch.phone}</span>
                </a>
              )}
              {whatsappNumber && (
                <a
                  href={whatsappChatLink(whatsappNumber, "")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 text-sm font-medium text-primary-ink transition-colors hover:text-primary-ink/80"
                >
                  <MessageCircle className="size-3.5 shrink-0" strokeWidth={1.75} />
                  {t("store.whatsappUs")}
                </a>
              )}
            </div>
          </div>
        )}

        {links.length > 0 && (
          <nav aria-label={t("pages.footerHeading")}>
            <div className="eyebrow text-muted-foreground">{t("pages.footerHeading")}</div>
            <ul className="mt-2 flex flex-col gap-1.5">
              {links.map((l) => (
                <li key={l.href}>
                  <a href={l.href} className="text-sm font-medium text-primary-ink transition-colors hover:text-primary-ink/80">{l.label}</a>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </footer>
  );
}
