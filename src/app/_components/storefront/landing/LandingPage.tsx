import Link from "next/link";
import type { ReactNode } from "react";
import { Check } from "lucide-react";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { Branch } from "@/server/branches/schema";
import type { PageDocument, Section } from "@/server/pages/sections";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { createI18n, type Locale } from "@/lib/i18n";
import { StorefrontSections } from "../sections/StorefrontSections";
import { StorefrontFooter, type FooterLink } from "../StorefrontFooter";

export type LandingProduct = PublishedMenu["categories"][number]["products"][number];

/**
 * A single-product landing page (#239): the shared section renderer for the
 * text, video and question blocks, plus the landing page's own — the product
 * hero with its gallery, the benefits list, the inline order form (passed in,
 * it is a client component) and the fixed buy button on phones. Escaped text
 * only, like every storefront section.
 */
export function LandingPage({
  tenant, accent, locale, themeStyle, doc, product, menu, branch, whatsappNumber, footerPages, orderForm,
}: {
  tenant: { name: string; logoUrl: string | null; primaryColor: string | null; currency: string };
  accent: string;
  locale: Locale;
  themeStyle: Record<string, string> | null;
  doc: PageDocument;
  product: LandingProduct;
  menu: PublishedMenu;
  branch: Branch | null;
  whatsappNumber: string | null;
  footerPages: FooterLink[];
  orderForm: ReactNode;
}) {
  const i18n = createI18n(locale);
  const brand = resolveStorefrontAccent(tenant.primaryColor, accent);
  const style = themeStyle ?? { "--primary": brand.accent, "--primary-ink": brand.ink, ...brandStyle(brand) };
  const name = i18n.text(product.nameEn, product.nameAr);
  const price = i18n.money(product.effectivePrice, tenant.currency);
  const hasBar = doc.sections.some((s) => s.type === "buy_bar" && !s.hidden);

  const renderExtra = (s: Section): ReactNode => {
    switch (s.type) {
      case "gallery_hero": {
        const st = s.settings;
        const images = [product.imageUrl, ...st.imageUrls].filter((u): u is string => Boolean(u));
        const headline = i18n.text(st.headlineEn, st.headlineAr) || name;
        const sub = i18n.text(st.subheadlineEn, st.subheadlineAr) || i18n.text(product.descriptionEn, product.descriptionAr);
        return (
          <section className="grid gap-6 px-4 py-6 sm:grid-cols-2 sm:px-6">
            {images.length > 0 && (
              <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto" aria-label={name}>
                {images.map((src, i) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={`${i}-${src}`} src={src} alt={i === 0 ? name : ""} loading={i === 0 ? "eager" : "lazy"} className="aspect-square w-full shrink-0 snap-center rounded-2xl object-cover" />
                ))}
              </div>
            )}
            <div className="flex flex-col justify-center gap-3">
              <h1 className="font-display text-3xl font-bold text-ink">{headline}</h1>
              {sub && <p className="whitespace-pre-line text-muted-foreground">{sub}</p>}
              <p dir="ltr" className="w-fit font-mono text-2xl text-primary-ink">{price}</p>
              <a href="#order" className="inline-flex w-fit rounded-[var(--sf-button-radius,9999px)] bg-primary px-6 py-3 font-semibold text-primary-foreground">
                {i18n.t("landing.orderNow")}
              </a>
            </div>
          </section>
        );
      }
      case "benefits": {
        const st = s.settings;
        const items = st.items.map((it) => i18n.text(it.textEn, it.textAr)).filter(Boolean);
        if (items.length === 0) return null;
        const heading = i18n.text(st.headingEn, st.headingAr);
        return (
          <section className="px-4 py-6 sm:px-6">
            {heading && <h2 className="mb-4 font-display text-xl font-bold text-primary-ink">{heading}</h2>}
            <ul className="grid gap-3 sm:grid-cols-2">
              {items.map((text, i) => (
                <li key={i} className="flex items-start gap-3 rounded-xl border border-border bg-card p-4 text-ink">
                  <Check className="mt-0.5 size-5 shrink-0 text-primary-ink" aria-hidden />
                  <span>{text}</span>
                </li>
              ))}
            </ul>
          </section>
        );
      }
      case "order_form": {
        const st = s.settings;
        const heading = i18n.text(st.headingEn, st.headingAr) || i18n.t("landing.orderNow");
        return (
          <section id="order" className="scroll-mt-4 px-4 py-6 sm:px-6">
            <div className="mx-auto max-w-md rounded-2xl border border-border bg-card p-5">
              <h2 className="font-display text-xl font-bold text-primary-ink">{heading}</h2>
              {orderForm}
            </div>
          </section>
        );
      }
      case "buy_bar": {
        const st = s.settings;
        return (
          <div data-testid="buy-bar" className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card/95 p-3 backdrop-blur sm:hidden">
            <a href="#order" className="flex items-center justify-between gap-3 rounded-[var(--sf-button-radius,9999px)] bg-primary px-5 py-3 font-semibold text-primary-foreground">
              <span>{i18n.text(st.labelEn, st.labelAr) || i18n.t("landing.buyNow")}</span>
              <span dir="ltr" className="font-mono">{price}</span>
            </a>
          </div>
        );
      }
      default:
        return null;
    }
  };

  return (
    <main data-sf-theme-root="" className={`min-h-screen bg-background ${hasBar ? "pb-24 sm:pb-0" : ""}`} style={style as React.CSSProperties}>
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-3 px-4 py-3 sm:px-6">
          <Link href="/" className="flex items-center gap-3 font-display text-lg font-bold text-ink">
            {tenant.logoUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={tenant.logoUrl} alt="" className="size-9 rounded-full object-cover" />
            )}
            {tenant.name}
          </Link>
        </div>
      </header>
      <div className="mx-auto w-full max-w-5xl pb-8">
        <StorefrontSections
          doc={doc}
          data={{ menu, banners: [], branch, currency: tenant.currency, locale }}
          renderExtra={renderExtra}
        />
      </div>
      <StorefrontFooter branch={branch} whatsappNumber={whatsappNumber} t={i18n.t} pages={footerPages} />
    </main>
  );
}
