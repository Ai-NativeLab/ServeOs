import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getPublishedMenu } from "@/server/catalog/service";
import { listBranches } from "@/server/branches/service";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { selectStorefrontTemplate, getVerticalStorefrontCopy, getCapabilities, VERTICAL_ACCENTS, type VerticalId } from "@/server/verticals";
import { resolveStorefrontTheme } from "@/server/themes/storefront";
import { storefrontThemeStyle } from "@/server/themes/render";
import { getPublishedLanding, getLandingDraftBySlug, recordLandingView } from "@/server/landing";
import { getRequestFooterPages } from "@/server/pages/storefront";
import { createI18n } from "@/lib/i18n";
import { dashboardOrigins } from "@/lib/urls";
import { ThemePreviewBridge, ThemePreviewExpired } from "@/app/_components/storefront/ThemePreviewBridge";
import { StorefrontThemeFonts } from "@/app/_components/storefront/StorefrontThemeFonts";
import { footerPageLinks } from "@/app/_components/storefront/StorefrontFooter";
import { LandingPage } from "@/app/_components/storefront/landing/LandingPage";

type Params = { params: Promise<{ slug: string }> };

/**
 * The request's store, landing page and product, or null (→ 404). Storefront
 * surface only; the `landingPages` capability must be on; the page must be
 * published (or previewed with a live link) and its product still on sale.
 */
async function load(slug: string) {
  const h = await headers();
  const tenantSlug = h.get("x-tenant-slug");
  if (h.get("x-surface") !== "storefront" || !tenantSlug) return null;
  const tenant = await getRequestTenantBySlug(tenantSlug);
  if (!tenant || !isTenantServable(tenant)) return null;
  if (!getCapabilities(tenant.vertical as VerticalId).landingPages) return null;
  const theme = await resolveStorefrontTheme(tenant.id, h.get("x-theme-preview"));
  if (theme.status === "expired") return { h, tenant, theme, landing: null, menu: null, product: null };
  const landing = theme.status === "preview"
    ? await getLandingDraftBySlug(tenant.id, slug).catch(() => null)
    : await getPublishedLanding(tenant.id, slug).catch(() => null);
  if (!landing) return null;
  const menu = await getPublishedMenu(tenant.id);
  const product = menu.categories.flatMap((c) => c.products).find((p) => p.id === landing.productId) ?? null;
  if (!product) return null;
  return { h, tenant, theme, landing, menu, product };
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { slug } = await params;
  const found = await load(slug);
  if (!found?.landing) return {};
  const locale = found.h.get("x-locale") === "ar" ? "ar" : "en";
  const title = createI18n(locale).text(found.landing.doc.titleEn, found.landing.doc.titleAr);
  const meta: Metadata = { title: `${title} · ${found.tenant.name}` };
  if (found.theme.status === "preview") return { ...meta, referrer: "no-referrer", robots: { index: false, follow: false } };
  return meta;
}

export default async function LandingRoute({ params, searchParams }: Params & { searchParams: Promise<{ pagesPreview?: string; branch?: string }> }) {
  const { slug } = await params;
  const found = await load(slug);
  if (!found) notFound();
  const { h, tenant, theme, landing, menu, product } = found;
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";
  const { t } = createI18n(locale);
  if (theme.status === "expired") {
    return <ThemePreviewExpired dashboardOrigins={dashboardOrigins()} label={t("theme.previewExpired")} />;
  }
  if (!landing || !menu || !product) notFound();
  const { pagesPreview } = await searchParams;

  // A shopper's visit counts; a preview never does. A failed count never fails the page.
  if (theme.status === "live") {
    await recordLandingView(tenant.id, landing.id).catch((error) => console.error("landing view count failed", { error }));
  }

  const [branches, whatsappNumber, footerPages] = await Promise.all([
    listBranches(tenant.id),
    getWhatsappNumber(tenant.id),
    getRequestFooterPages(tenant.id),
  ]);
  const vertical = selectStorefrontTemplate(tenant.vertical);
  const copy = getVerticalStorefrontCopy(vertical, locale);

  return (
    <>
      <StorefrontThemeFonts />
      {theme.status === "preview" && (
        <ThemePreviewBridge
          dashboardOrigins={dashboardOrigins()}
          label={t(pagesPreview === "1" ? "pages.previewBanner" : "theme.previewBanner")}
        />
      )}
      <LandingPage
        tenant={{ name: tenant.name, logoUrl: tenant.logoUrl, primaryColor: tenant.primaryColor, currency: tenant.currency }}
        accent={VERTICAL_ACCENTS[vertical]}
        locale={locale}
        themeStyle={storefrontThemeStyle(theme.theme)}
        doc={landing.doc}
        product={product}
        menu={menu}
        branch={branches[0] ?? null}
        whatsappNumber={copy.showWhatsapp ? whatsappNumber : null}
        footerPages={footerPageLinks(footerPages, locale)}
        orderForm={null}
      />
    </>
  );
}
