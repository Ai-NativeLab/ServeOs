import Link from "next/link";
import type { Branch } from "@/server/branches/schema";
import type { PageDocument } from "@/server/pages/sections";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { createI18n, type Locale } from "@/lib/i18n";
import { StorefrontFooter, type FooterLink } from "../StorefrontFooter";
import { StorefrontSections, type SectionData } from "./StorefrontSections";

/**
 * A policy or custom store page (#238): the store's name as a link home, the
 * page title, its sections and the store footer — themed exactly like the
 * home page (the published theme, or the same pre-theme expression).
 */
export function StorefrontPageShell({
  tenant, accent, locale, themeStyle, doc, data, branch, whatsappNumber, footerPages,
}: {
  tenant: { name: string; logoUrl: string | null; primaryColor: string | null };
  /** The vertical's accent — the fallback when the merchant has not chosen a colour. */
  accent: string;
  locale: Locale;
  themeStyle: Record<string, string> | null;
  doc: PageDocument;
  data: Omit<SectionData, "locale">;
  branch: Branch | null;
  whatsappNumber: string | null;
  footerPages: FooterLink[];
}) {
  const i18n = createI18n(locale);
  const brand = resolveStorefrontAccent(tenant.primaryColor, accent);
  const style = themeStyle ?? { "--primary": brand.accent, "--primary-ink": brand.ink, ...brandStyle(brand) };
  const title = i18n.text(doc.titleEn, doc.titleAr);

  return (
    <main data-sf-theme-root="" className="min-h-screen bg-background" style={style as React.CSSProperties}>
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-3 px-4 py-3 sm:px-6">
          <Link href="/" className="flex items-center gap-3 font-display text-lg font-bold text-ink">
            {tenant.logoUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={tenant.logoUrl} alt="" className="size-9 rounded-full object-cover" />
            )}
            {tenant.name}
          </Link>
          <Link href="/" className="ms-auto text-sm font-medium text-primary-ink">{i18n.t("common.backToStore")}</Link>
        </div>
      </header>
      <div className="mx-auto w-full max-w-5xl pb-16">
        {title && <h1 className="px-4 pt-8 font-display text-3xl font-bold text-ink sm:px-6">{title}</h1>}
        <StorefrontSections doc={doc} data={{ ...data, locale }} />
      </div>
      <StorefrontFooter branch={branch} whatsappNumber={whatsappNumber} t={i18n.t} pages={footerPages} />
    </main>
  );
}
