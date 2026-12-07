import type { ReactNode } from "react";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { Banner } from "@/server/banners/schema";
import type { OpeningHours } from "@/server/branches/schema";
import { parseVideoUrl, videoEmbedSrc, type PageDocument, type Section } from "@/server/pages/sections";
import { createI18n, type Locale, type MessageKey } from "@/lib/i18n";

/**
 * Renders a page's section list (#238). Server-rendered, text only: every
 * merchant string reaches the page as a React text node (escaped), every link
 * was validated when the page was saved, and the only iframe source is the
 * one `videoEmbedSrc` builds from an allow-listed provider and id.
 */
export type SectionData = {
  menu: PublishedMenu;
  banners: Banner[];
  branch: { name: string; address: string | null; phone: string | null; openingHours: OpeningHours } | null;
  currency: string;
  locale: Locale;
};

type MenuProduct = PublishedMenu["categories"][number]["products"][number];
type T = ReturnType<typeof createI18n>;

export function StorefrontSections({
  doc, data, banners, catalog, renderExtra,
}: {
  doc: PageDocument;
  data: SectionData;
  /** The template's own banner strip (home page). */
  banners?: ReactNode;
  /** The template's own catalog block (home page). */
  catalog?: ReactNode;
  /** Renders the block types this component does not know (the landing page's own, #239). */
  renderExtra?: (section: Section) => ReactNode;
}) {
  const i18n = createI18n(data.locale);
  return (
    <>
      {doc.sections.filter((s) => !s.hidden).map((s) => {
        const body = renderSection(s, data, i18n, { banners, catalog }) ?? renderExtra?.(s) ?? null;
        if (body === null) return null;
        return (
          <div key={s.id} data-section-id={s.id} data-section-type={s.type} className="scroll-mt-24">
            {body}
          </div>
        );
      })}
    </>
  );
}

function Heading({ en, ar, i18n }: { en: string; ar: string; i18n: T }) {
  const value = i18n.text(en, ar);
  return value ? <h2 className="mb-4 font-display text-xl font-bold text-primary-ink">{value}</h2> : null;
}

const pad = "px-4 py-6 sm:px-6";

function productsById(menu: PublishedMenu): Map<string, MenuProduct> {
  return new Map(menu.categories.flatMap((c) => c.products).map((p) => [p.id, p]));
}

function ProductTile({ p, i18n, currency }: { p: MenuProduct; i18n: T; currency: string }) {
  const name = i18n.text(p.nameEn, p.nameAr);
  return (
    <a href={`/?product=${encodeURIComponent(p.id)}`} className="group flex flex-col overflow-hidden rounded-xl border border-border bg-card">
      {p.imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={p.imageUrl} alt={name} loading="lazy" className="aspect-square w-full object-cover" />
      ) : (
        <div className="aspect-square w-full bg-muted" aria-hidden />
      )}
      <div className="flex flex-1 flex-col gap-1 p-3">
        <span className="font-sans text-sm font-semibold text-ink">{name}</span>
        <span dir="ltr" className="font-mono text-sm text-primary-ink">{i18n.money(p.effectivePrice, currency)}</span>
      </div>
    </a>
  );
}

function renderSection(
  s: Section, data: SectionData, i18n: T, slots: { banners?: ReactNode; catalog?: ReactNode },
): ReactNode | null | undefined {
  switch (s.type) {
    case "catalog":
      return slots.catalog || null;
    case "banners":
      return slots.banners || null;
    case "hero": {
      const st = s.settings;
      const heading = i18n.text(st.headingEn, st.headingAr);
      const sub = i18n.text(st.subheadingEn, st.subheadingAr);
      const cta = i18n.text(st.ctaLabelEn, st.ctaLabelAr);
      if (!heading && !sub && !st.imageUrl) return null;
      return (
        <section className={pad}>
          <div className="relative overflow-hidden rounded-2xl bg-card">
            {st.imageUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={st.imageUrl} alt="" className="h-56 w-full object-cover sm:h-72" />
            )}
            <div className={st.imageUrl ? "absolute inset-0 flex flex-col justify-end gap-2 bg-gradient-to-t from-black/60 to-transparent p-5 text-white" : "flex flex-col gap-2 p-5"}>
              {heading && <h2 className="font-display text-2xl font-bold">{heading}</h2>}
              {sub && <p className="text-sm whitespace-pre-line">{sub}</p>}
              {cta && st.ctaHref && (
                <a href={st.ctaHref} className="mt-1 inline-flex w-fit rounded-[var(--sf-button-radius,9999px)] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
                  {cta}
                </a>
              )}
            </div>
          </div>
        </section>
      );
    }
    case "category_tiles": {
      const st = s.settings;
      const cats = st.categoryIds.length > 0
        ? st.categoryIds.map((id) => data.menu.categories.find((c) => c.id === id)).filter((c) => c !== undefined)
        : data.menu.categories;
      if (cats.length === 0) return null;
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {cats.map((c) => (
              <a key={c.id} href={`/#category-${encodeURIComponent(c.id)}`} className="flex min-h-20 items-end overflow-hidden rounded-xl border border-border bg-card p-3 font-semibold text-ink">
                {i18n.text(c.nameEn, c.nameAr)}
              </a>
            ))}
          </div>
        </section>
      );
    }
    case "product_grid": {
      const st = s.settings;
      const byId = productsById(data.menu);
      const products = st.source === "picked"
        ? st.productIds.map((id) => byId.get(id)).filter((p): p is MenuProduct => p !== undefined)
        : (data.menu.categories.find((c) => c.id === st.categoryId)?.products ?? []);
      const shown = products.slice(0, st.limit);
      if (shown.length === 0) return null;
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {shown.map((p) => <ProductTile key={p.id} p={p} i18n={i18n} currency={data.currency} />)}
          </div>
        </section>
      );
    }
    case "featured_product": {
      const st = s.settings;
      const p = productsById(data.menu).get(st.productId);
      if (!p) return null;
      const name = i18n.text(p.nameEn, p.nameAr);
      const blurb = i18n.text(st.blurbEn, st.blurbAr) || i18n.text(p.descriptionEn, p.descriptionAr);
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <a href={`/?product=${encodeURIComponent(p.id)}`} className="grid overflow-hidden rounded-2xl border border-border bg-card sm:grid-cols-2">
            {p.imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={p.imageUrl} alt={name} loading="lazy" className="aspect-[4/3] w-full object-cover" />
            ) : <div className="aspect-[4/3] w-full bg-muted" aria-hidden />}
            <div className="flex flex-col justify-center gap-2 p-5">
              <span className="font-display text-xl font-bold text-ink">{name}</span>
              {blurb && <p className="text-sm whitespace-pre-line text-muted-foreground">{blurb}</p>}
              <span dir="ltr" className="font-mono text-primary-ink">{i18n.money(p.effectivePrice, data.currency)}</span>
              <span className="mt-1 inline-flex w-fit rounded-[var(--sf-button-radius,9999px)] bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">
                {i18n.t("sections.viewProduct")}
              </span>
            </div>
          </a>
        </section>
      );
    }
    case "faq": {
      const st = s.settings;
      const items = st.items
        .map((it) => ({ q: i18n.text(it.questionEn, it.questionAr), a: i18n.text(it.answerEn, it.answerAr) }))
        .filter((it) => it.q);
      if (items.length === 0) return null;
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <div className="divide-y divide-border rounded-xl border border-border bg-card">
            {items.map((it, i) => (
              <details key={i} className="group px-4 py-3">
                <summary className="cursor-pointer font-semibold text-ink">{it.q}</summary>
                {it.a && <p className="mt-2 text-sm whitespace-pre-line text-muted-foreground">{it.a}</p>}
              </details>
            ))}
          </div>
        </section>
      );
    }
    case "text_image": {
      const st = s.settings;
      const heading = i18n.text(st.headingEn, st.headingAr);
      const body = i18n.text(st.bodyEn, st.bodyAr);
      if (!heading && !body && !st.imageUrl) return null;
      return (
        <section className={pad}>
          <div className={`grid items-center gap-6 ${st.imageUrl ? "sm:grid-cols-2" : ""}`}>
            {st.imageUrl && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={st.imageUrl} alt="" loading="lazy" className={`w-full rounded-2xl object-cover ${st.imagePosition === "end" ? "sm:order-last" : ""}`} />
            )}
            <div>
              {heading && <h2 className="mb-3 font-display text-xl font-bold text-primary-ink">{heading}</h2>}
              {body && <p className="whitespace-pre-line text-ink">{body}</p>}
            </div>
          </div>
        </section>
      );
    }
    case "video": {
      const st = s.settings;
      const ref = parseVideoUrl(st.url);
      if (!ref) return null;
      const title = i18n.text(st.headingEn, st.headingAr);
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <div className="aspect-video overflow-hidden rounded-2xl bg-black">
            <iframe
              src={videoEmbedSrc(ref)}
              title={title || i18n.t("sections.video")}
              className="h-full w-full"
              loading="lazy"
              referrerPolicy="strict-origin-when-cross-origin"
              // allow-popups(-to-escape-sandbox): the player's own "Watch on
              // YouTube / Vimeo" link opens a normal tab instead of doing nothing.
              sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
              allow="encrypted-media; picture-in-picture; fullscreen"
              allowFullScreen
            />
          </div>
        </section>
      );
    }
    case "store_info": {
      const st = s.settings;
      const b = data.branch;
      if (!b) return null;
      const mapHref = st.mapUrl
        || (b.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(b.address)}` : "");
      return (
        <section className={pad}>
          <Heading en={st.headingEn} ar={st.headingAr} i18n={i18n} />
          <div className="grid gap-6 rounded-xl border border-border bg-card p-5 sm:grid-cols-2">
            <div>
              <div className="eyebrow text-muted-foreground">{i18n.t("store.findUs")}</div>
              <p className="mt-2 font-semibold text-ink">{b.name}</p>
              {b.address && <p className="mt-1 text-sm text-muted-foreground">{b.address}</p>}
              {b.phone && <a href={`tel:${b.phone}`} dir="ltr" className="mt-1 block text-sm font-medium text-primary-ink">{b.phone}</a>}
              {st.showMap && mapHref && (
                <a href={mapHref} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-sm font-semibold text-primary-ink underline">
                  {i18n.t("sections.openMap")}
                </a>
              )}
            </div>
            {st.showHours && b.openingHours.length > 0 && (
              <div>
                <div className="eyebrow text-muted-foreground">{i18n.t("store.hours")}</div>
                <dl className="mt-2 space-y-1 text-sm">
                  {b.openingHours.map((h) => (
                    <div key={h.day} className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">{i18n.t(`day.${h.day}` as MessageKey)}</dt>
                      <dd dir="ltr" className="font-mono text-ink">{h.closed ? i18n.t("store.dayClosed") : `${h.open}–${h.close}`}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </div>
        </section>
      );
    }
    default:
      // Landing-page blocks (#239) are rendered by the landing page itself.
      return undefined;
  }
}
