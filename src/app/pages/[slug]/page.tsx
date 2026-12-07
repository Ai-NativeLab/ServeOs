import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getPublishedMenu } from "@/server/catalog/service";
import { listBranches } from "@/server/branches/service";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { selectStorefrontTemplate, getVerticalStorefrontCopy, VERTICAL_ACCENTS } from "@/server/verticals";
import { resolveStorefrontTheme } from "@/server/themes/storefront";
import { storefrontThemeStyle } from "@/server/themes/render";
import { resolveStorefrontPage, getRequestFooterPages } from "@/server/pages/storefront";
import { requestOrigin, storePageAlternates } from "@/server/pages/seo";
import { createI18n } from "@/lib/i18n";
import { dashboardOrigins } from "@/lib/urls";
import { ThemePreviewBridge, ThemePreviewExpired } from "@/app/_components/storefront/ThemePreviewBridge";
import { StorefrontThemeFonts } from "@/app/_components/storefront/StorefrontThemeFonts";
import { footerPageLinks } from "@/app/_components/storefront/StorefrontFooter";
import { StorefrontPageShell } from "@/app/_components/storefront/sections/StorefrontPageShell";

type Params = { params: Promise<{ slug: string }> };

/** The request's store and page, or null. Only ever on the storefront surface. */
async function load(slug: string) {
  const h = await headers();
  const tenantSlug = h.get("x-tenant-slug");
  if (h.get("x-surface") !== "storefront" || !tenantSlug) return null;
  const tenant = await getRequestTenantBySlug(tenantSlug);
  if (!tenant || !isTenantServable(tenant)) return null;
  const theme = await resolveStorefrontTheme(tenant.id, h.get("x-theme-preview"));
  const page = theme.status === "expired" ? null : await resolveStorefrontPage(tenant.id, slug, theme.status);
  return { h, tenant, theme, page };
}

/**
 * The page's own title with the store's name, and its canonical URL on the
 * store's host (`storePageAlternates`: one URL serves both languages on this
 * base). A preview (the only way an unpublished page is ever shown) is never
 * indexed and never sends the secret link on as a referrer; the proxy sets
 * the matching headers.
 */
export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { slug } = await params;
  const found = await load(slug);
  if (!found?.page) return {};
  const locale = found.h.get("x-locale") === "ar" ? "ar" : "en";
  const title = createI18n(locale).text(found.page.doc.titleEn, found.page.doc.titleAr);
  const meta: Metadata = { title: `${title} · ${found.tenant.name}` };
  if (found.theme.status === "preview") return { ...meta, referrer: "no-referrer", robots: { index: false, follow: false } };
  const origin = requestOrigin(found.h.get("host"), found.h.get("x-forwarded-proto"));
  return origin ? { ...meta, alternates: storePageAlternates(origin, found.page.slug) } : meta;
}

export default async function StorePage({ params, searchParams }: Params & { searchParams: Promise<{ pagesPreview?: string }> }) {
  const { slug } = await params;
  const found = await load(slug);
  if (!found) notFound();
  const { h, tenant, theme, page } = found;
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";
  const { t } = createI18n(locale);
  if (theme.status === "expired") {
    return <ThemePreviewExpired dashboardOrigins={dashboardOrigins()} label={t("theme.previewExpired")} />;
  }
  if (!page) notFound();
  const { pagesPreview } = await searchParams;

  const [menu, branches, whatsappNumber, footerPages] = await Promise.all([
    getPublishedMenu(tenant.id),
    listBranches(tenant.id),
    getWhatsappNumber(tenant.id),
    getRequestFooterPages(tenant.id),
  ]);
  const vertical = selectStorefrontTemplate(tenant.vertical);
  const copy = getVerticalStorefrontCopy(vertical, locale);
  const branch = branches[0] ?? null;

  return (
    <>
      <StorefrontThemeFonts />
      {theme.status === "preview" && (
        <ThemePreviewBridge
          dashboardOrigins={dashboardOrigins()}
          label={t(pagesPreview === "1" ? "pages.previewBanner" : "theme.previewBanner")}
        />
      )}
      <StorefrontPageShell
        tenant={{ name: tenant.name, logoUrl: tenant.logoUrl, primaryColor: tenant.primaryColor }}
        accent={VERTICAL_ACCENTS[vertical]}
        locale={locale}
        themeStyle={storefrontThemeStyle(theme.theme)}
        doc={page.doc}
        data={{ menu, banners: [], branch, currency: tenant.currency }}
        branch={branch}
        whatsappNumber={copy.showWhatsapp ? whatsappNumber : null}
        footerPages={footerPageLinks(footerPages, locale)}
      />
    </>
  );
}
