import type { PublishedMenu } from "@/server/catalog/schema";
import type { Banner } from "@/server/banners/schema";
import type { Branch } from "@/server/branches/schema";
import type { BranchOpenState } from "@/server/branches/slots";
import type { Tenant } from "@/server/tenancy/schema";
import type { VerticalStorefrontCopy } from "@/server/verticals";
import { Hero } from "../Hero";
import { OpenStateBanner } from "../OpenStateBanner";
import { RecentOrderStrip } from "../RecentOrderStrip";
import { StorefrontMenu } from "@/app/_components/StorefrontMenu";
import { StorefrontFooter, type FooterLink } from "../StorefrontFooter";
import { BranchSelector } from "@/app/_components/BranchSelector";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { brandStyle, resolveStorefrontAccent } from "@/lib/brand-color";
import { createI18n, type Locale } from "@/lib/i18n";
import type { PageDocument } from "@/server/pages/sections";
import { StorefrontSections } from "../sections/StorefrontSections";

export type StorefrontTemplateProps = {
  tenant: Pick<Tenant, "name" | "logoUrl" | "coverImageUrl" | "tagline" | "cuisine" | "currency" | "primaryColor">;
  /** The vertical's accent — the fallback when the merchant has not chosen a colour. */
  accent: string;
  config: VerticalStorefrontCopy;
  banners: Banner[];
  menu: PublishedMenu;
  branches: Branch[];
  branchSummaries: { id: string; name: string; open: boolean }[];
  activeBranch: Branch | null;
  openState: BranchOpenState | null;
  paused: boolean;
  orderingEnabled: boolean;
  slug: string;
  popularIds: string[];
  whatsappNumber: string | null;
  openLabel?: string | null;
  etaLabel?: string | null;
  minOrderLabel?: string | null;
  /** The shopper's language (proxy `x-locale`). Defaults to English. */
  locale?: Locale;
  /** Shop verticals inject their catalog UI here; undefined = restaurant menu. */
  catalog?: React.ReactNode;
  /**
   * The published (or previewed) theme's compiled variables, from
   * `storefrontThemeStyle`. Null/absent = no theme: the store renders through
   * the pre-theme expression below, unchanged.
   */
  themeStyle?: Record<string, string> | null;
  /**
   * The published (or previewed) home section layout (#238). Null/absent = no
   * layout: the store renders exactly the tree it always had.
   */
  sectionLayout?: PageDocument | null;
  /** Published store pages for the footer (#238). Absent/empty = the footer as before. */
  footerPages?: FooterLink[];
};

export function StorefrontShell(props: StorefrontTemplateProps) {
  const {
    tenant, accent: verticalAccent, config, banners, menu, branches, branchSummaries,
    activeBranch, openState, paused, orderingEnabled, slug, popularIds,
    whatsappNumber, openLabel, etaLabel, minOrderLabel,
  } = props;
  const { t, text } = createI18n(props.locale ?? "en");

  // The merchant's own colour wins when they picked one (with a foreground
  // chosen by contrast); otherwise the vertical's accent, exactly as before.
  const brand = resolveStorefrontAccent(tenant.primaryColor, verticalAccent);
  const { accent } = brand;
  // A theme (#196) carries every token, its own brand colour included; without
  // one the store keeps exactly the expression it always had.
  const style = props.themeStyle ?? { "--primary": accent, "--primary-ink": brand.ink, ...brandStyle(brand) };

  const layout = props.sectionLayout ?? null;
  // Without a section layout these render exactly where they always did; with
  // one, the banners and catalog sections place them (the catalog then without
  // the cart-bar clearance, which moves to the end of the page).
  const bannersBlock = banners.length > 0 && (
    <section className="flex gap-3 overflow-x-auto px-4 py-4 sm:px-6">
      {banners.map((b) => (
        <a key={b.id} href={b.linkUrl ?? "#"} className="shrink-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={b.imageUrl} alt={text(b.titleEn, b.titleAr)} className="h-36 rounded-xl object-cover" />
        </a>
      ))}
    </section>
  );
  const catalogBlock = (className: string) => (
    <section className={className}>
      <h2 className="mb-4 font-display text-xl font-bold text-primary-ink">
        {config.menuHeading}
      </h2>
      {menu.categories.length === 0 ? (
        <EmptyState title={config.emptyMenuTitle} description={config.emptyMenuDesc} />
      ) : (
        props.catalog ?? (
          <StorefrontMenu
            menu={menu}
            branchId={activeBranch?.id ?? null}
            slug={slug}
            orderingEnabled={orderingEnabled && !paused}
            preorderOnly={openState !== null && !openState.open && !paused}
            branches={branchSummaries}
            currency={tenant.currency}
            popularIds={[...popularIds]}
          />
        )
      )}
    </section>
  );
  const branchBlock = branches.length > 1 && (
    <section className="px-4 pb-2 sm:px-6">
      <BranchSelector branches={branches} currentBranchId={activeBranch?.id ?? undefined} />
    </section>
  );

  return (
    // The accent is scoped onto --primary for the whole storefront
    // subtree, rather than threaded as a prop into each control. Product cards,
    // the search focus ring and CartBar all style off --primary, so they were
    // rendering restaurant coral under a green pharmacy / amber timber heading —
    // and every NEW control would have inherited that bug unless someone
    // remembered to pass accent down. Overriding the token fixes them all at
    // once and keeps future components correct by default.
    // data-sf-theme-root: the preview bridge re-themes this element, and the
    // storefront font rules in globals.css resolve the theme's type here.
    <main data-sf-theme-root="" className="min-h-screen bg-background" style={style as React.CSSProperties}>
      <Hero
        name={tenant.name}
        logoUrl={tenant.logoUrl}
        coverImageUrl={tenant.coverImageUrl}
        tagline={tenant.tagline}
        cuisine={tenant.cuisine}
        area={activeBranch?.address ?? null}
        openLabel={openLabel}
        etaLabel={etaLabel}
        minOrderLabel={minOrderLabel}
      />

      {openState && <OpenStateBanner state={openState} paused={paused} t={t} />}

      {/* The design is phone-first; on desktop everything below the full-bleed
          hero lives in the same 1024px column the dashboard uses. */}
      <div className="mx-auto w-full max-w-5xl">
      <RecentOrderStrip slug={slug} />

      {layout ? (
        <>
          {branchBlock}
          <StorefrontSections
            doc={layout}
            data={{ menu, banners, branch: activeBranch ?? branches[0] ?? null, currency: tenant.currency, locale: props.locale ?? "en" }}
            banners={bannersBlock}
            catalog={catalogBlock("px-4 py-6 sm:px-6")}
          />
          <div className="pb-32" />
        </>
      ) : (
        <>
          {bannersBlock}
          {branchBlock}
          {catalogBlock("px-4 pb-32 sm:px-6")}
        </>
      )}
      </div>

      <StorefrontFooter
        branch={activeBranch ?? branches[0] ?? null}
        whatsappNumber={config.showWhatsapp ? whatsappNumber : null}
        t={t}
        pages={props.footerPages}
      />
    </main>
  );
}
