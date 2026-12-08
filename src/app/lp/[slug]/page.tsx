import type { Metadata } from "next";
import { headers } from "next/headers";
import { after } from "next/server";
import { cache } from "react";
import { notFound } from "next/navigation";
import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getPublishedMenu } from "@/server/catalog/service";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { selectStorefrontTemplate, getVerticalStorefrontCopy, getCapabilities, VERTICAL_ACCENTS, type VerticalId } from "@/server/verticals";
import { resolveStorefrontTheme } from "@/server/themes/storefront";
import { storefrontThemeStyle } from "@/server/themes/render";
import { getPublishedLanding, getLandingDraftBySlug, recordLandingView, isCountedVisitor, orderFormButtonLabel } from "@/server/landing";
import { getRequestFooterPages } from "@/server/pages/storefront";
import { createI18n } from "@/lib/i18n";
import { dashboardOrigins } from "@/lib/urls";
import { ThemePreviewBridge, ThemePreviewExpired } from "@/app/_components/storefront/ThemePreviewBridge";
import { StorefrontThemeFonts } from "@/app/_components/storefront/StorefrontThemeFonts";
import { footerPageLinks } from "@/app/_components/storefront/StorefrontFooter";
import { LandingPage } from "@/app/_components/storefront/landing/LandingPage";
import { LandingOrderForm } from "@/app/_components/storefront/landing/LandingOrderForm";
import { loadCheckoutContext } from "@/app/checkout/checkout-context";

type Params = { params: Promise<{ slug: string }> };

/** The client address as the audit fingerprint reads it: first X-Forwarded-For hop, else X-Real-IP. */
function clientIp(h: Headers): string | null {
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return first || h.get("x-real-ip")?.trim() || null;
}

/**
 * The request's store, landing page and product, or null (→ 404). Storefront
 * surface only; the `landingPages` capability must be on; the page must be
 * published (or previewed with a live link) and its product still on sale.
 * React `cache`: generateMetadata and the page share one load per request.
 */
const load = cache(async (slug: string) => {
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
  // Prescription-only medicines are never advertised here (the service
  // already refuses them; the published menu is checked again as served).
  if (!product || product.requiresPrescription) return null;
  return { h, tenant, theme, landing, menu, product };
});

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
  const { pagesPreview, branch: branchParam } = await searchParams;

  // A shopper's visit counts — once a day per visitor; never a preview, a
  // bot, a link preview or a router prefetch — and only after the response
  // has been sent: nothing on the page waits on the write, and a failed count
  // never reaches the shopper. Request headers are read here, not in after().
  const visitor = { ip: clientIp(h), userAgent: h.get("user-agent") };
  const prefetch = h.get("next-router-prefetch") === "1" || /prefetch/i.test(`${h.get("purpose") ?? ""} ${h.get("sec-purpose") ?? ""}`);
  if (theme.status === "live" && !prefetch && isCountedVisitor(visitor)) {
    const tenantId = tenant.id;
    const landingId = landing.id;
    after(() => recordLandingView(tenantId, landingId, visitor)
      .then(() => undefined, (error) => console.error("landing view count failed", { tenantId, error })));
  }

  // The checkout data /checkout itself uses — same fulfilment, slots,
  // payment methods, prescription and fiscal behaviour.
  const [checkout, whatsappNumber, footerPages] = await Promise.all([
    loadCheckoutContext(tenant, branchParam),
    getWhatsappNumber(tenant.id),
    getRequestFooterPages(tenant.id),
  ]);
  const vertical = selectStorefrontTemplate(tenant.vertical);
  const copy = getVerticalStorefrontCopy(vertical, locale);
  const { branch, branches } = checkout;

  const orderForm = branch ? (
    <LandingOrderForm
      product={product}
      landingPageId={landing.id}
      buttonLabel={orderFormButtonLabel(landing.doc, locale)}
      checkout={{
        slug: tenant.slug, branchId: branch.id, branchName: branch.name, pricing: checkout.pricing,
        currency: tenant.currency, openNow: checkout.openNow, slots: checkout.slots, methods: checkout.methods,
        country: tenant.country, initialName: checkout.me?.name ?? "", initialPhone: checkout.me?.phone ?? "",
        initialAddress: checkout.me?.defaultAddressText ?? "",
        initialEmail: checkout.fiscalEnabled ? (checkout.me?.email ?? "") : "",
        fiscalEnabled: checkout.fiscalEnabled,
        customer: checkout.me ? { id: checkout.me.id, name: checkout.me.name, email: checkout.me.email } : null,
        rxProductIds: checkout.rxProductIds,
      }}
    />
  ) : (
    // Several branches and none chosen: pick one first, as /checkout asks.
    <nav aria-label={t("landing.chooseBranch")} className="mt-4 grid gap-2">
      <p className="text-sm font-medium">{t("landing.chooseBranch")}</p>
      {branches.map((b) => (
        <a key={b.id} href={`?branch=${encodeURIComponent(b.id)}#order`} className="rounded-lg border border-border px-4 py-3 text-sm font-semibold text-ink">
          {b.name}
        </a>
      ))}
    </nav>
  );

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
        branch={branch ?? branches[0] ?? null}
        whatsappNumber={copy.showWhatsapp ? whatsappNumber : null}
        footerPages={footerPageLinks(footerPages, locale)}
        orderForm={orderForm}
      />
    </>
  );
}
