import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getPublishedMenu } from "@/server/catalog/service";
import { getActiveBanners } from "@/server/banners/service";
import { listBranches, listDeliveryAreas } from "@/server/branches/service";
import { hasFeature } from "@/server/entitlements/service";
import { getBranchOpenState, isBranchOrderableAt } from "@/server/branches/slots";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { getPopularProductIds } from "@/server/catalog/popular";
import { createI18n } from "@/lib/i18n";
import { selectStorefrontTemplate, getVerticalTerms, type VerticalId } from "@/server/verticals";
import { redeemHandoff } from "@/server/whatsapp/handoff";
import { HandoffCartSeed } from "./HandoffCartSeed";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { CartLine as StoreCartLine } from "@/app/_components/cart";
import { RestaurantStorefront } from "./templates/RestaurantStorefront";
import { RetailStorefront } from "./templates/RetailStorefront";
import { PharmacyStorefront } from "./templates/PharmacyStorefront";
import { TimberStorefront } from "./templates/TimberStorefront";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { JsonLd } from "@/app/_components/JsonLd";
import { businessJsonLd, type JsonLd as JsonLdData } from "@/lib/seo/json-ld";
import { socialImage } from "@/server/seo/metadata";

export type StorefrontFocus = {
  /** Show only this category (a category page, or a product page's category). */
  categoryId?: string;
  /** Open this product's sheet on arrival (a product page). */
  productId?: string;
  /** With this variant chosen (a feed item's link: `?variant=<id>`). */
  variantId?: string;
};

/**
 * The storefront for one store, shared by the home page and the product and
 * category pages (G2): the same template, optionally narrowed to one category
 * with one product's sheet open, so a crawler and a shopper see the same page.
 */
export async function renderStorefront({
  slug, locale, branchId, handoff, focus = {}, origin = null, structuredData = [],
}: {
  /** The request's origin; with it, the home page carries the store's JSON-LD. */
  origin?: string | null;
  /** Page-specific structured data (product, breadcrumbs). */
  structuredData?: JsonLdData[];
  slug: string;
  locale: "en" | "ar";
  branchId?: string;
  handoff?: string;
  focus?: StorefrontFocus;
}): Promise<React.ReactElement> {
  const { t, tn, money } = createI18n(locale);
  const tenant = await getRequestTenantBySlug(slug);
  if (!tenant) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("common.notFound")} />
      </main>
    );
  }
  if (!isTenantServable(tenant)) {
    const terms = getVerticalTerms(selectStorefrontTemplate(tenant.vertical as VerticalId));
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={tenant.name} description={terms.gettingReadyBody[locale]} />
      </main>
    );
  }

  // A WhatsApp cart handed to the storefront. Redeemed server-side,
  // single-use, and scoped by RLS to THIS host's tenant — a token minted for
  // another tenant returns null here rather than rendering their cart under
  // our brand. The tenant comes from the host header, never from the token.
  const handoffToken = handoff ? await redeemHandoff(tenant.id, handoff) : null;

  const [banners, fullMenu, branches, orderingEnabled, whatsappNumber, popularSet] = await Promise.all([
    getActiveBanners(tenant.id),
    getPublishedMenu(tenant.id, branchId),
    listBranches(tenant.id),
    hasFeature(tenant.id, "online_ordering"),
    getWhatsappNumber(tenant.id),
    getPopularProductIds(tenant.id),
  ]);

  // A category or product page shows that one category; everything else is unchanged.
  const menu: PublishedMenu = focus.categoryId
    ? { ...fullMenu, categories: fullMenu.categories.filter((c) => c.id === focus.categoryId) }
    : fullMenu;

  const activeBranch =
    branches.length === 1 ? branches[0] : (branches.find((b) => b.id === branchId) ?? null);
  const now = new Date();
  const openState = activeBranch ? getBranchOpenState(activeBranch, tenant.timezone, now) : null;
  const paused = activeBranch ? !activeBranch.isActive || !activeBranch.acceptingOrders : false;
  const branchSummaries = branches.map((b) => ({
    id: b.id,
    name: b.name,
    open: isBranchOrderableAt(b, tenant.timezone, now),
  }));

  const areas = activeBranch ? await listDeliveryAreas(tenant.id, activeBranch.id) : [];
  const activeAreas = areas.filter((a) => a.isActive);

  const openLabel = !openState
    ? undefined
    : openState.open
      ? openState.closesAt ? t("store.openCloses", { time: openState.closesAt }) : t("store.open")
      : openState.opensAt ? t("store.closedOpens", { time: openState.opensAt }) : t("store.closed");

  const etaMinutesList = activeAreas
    .map((a) => a.etaMinutes)
    .filter((m): m is number => m !== null);
  const etaLabel =
    etaMinutesList.length === 0
      ? undefined
      : (() => {
          const min = Math.min(...etaMinutesList);
          const max = Math.max(...etaMinutesList);
          return t("time.approx", {
            duration: min === max ? tn("time.minutes", min) : tn("time.minutesRange", max, { min, max }),
          });
        })();

  const minOrderAmounts = activeAreas
    .map((a) => Number(a.minOrderAmount))
    .filter((n) => n > 0);
  const minOrderLabel =
    minOrderAmounts.length === 0
      ? undefined
      : t("store.minOrder", { amount: money(Math.min(...minOrderAmounts), tenant.currency) });

  const resolvedVertical = selectStorefrontTemplate(tenant.vertical);
  const Template = {
    restaurant: RestaurantStorefront,
    retail: RetailStorefront,
    pharmacy: PharmacyStorefront,
    timber: TimberStorefront,
  }[resolvedVertical];

  // Resolve the handed-off id-only lines against the published menu NOW, so
  // the seeded cart carries current names and prices — a line whose product
  // has since unpublished simply drops out.
  const handoffLines = handoffToken ? resolveHandoffLines(menu, handoffToken.cart) : [];

  // G2: the store itself, on its home page — Restaurant or Store (LocalBusiness)
  // with the first branch's address, phone and hours.
  const home = !focus.categoryId && !focus.productId;
  const firstBranch = activeBranch ?? branches[0] ?? null;
  const pageData: JsonLdData[] = [
    ...(home && origin
      ? [businessJsonLd({
        vertical: resolvedVertical, name: tenant.name, description: tenant.tagline, url: `${origin}/`,
        logo: socialImage([tenant.logoUrl], process.env.SUPABASE_URL),
        image: socialImage([tenant.coverImageUrl], process.env.SUPABASE_URL),
        telephone: firstBranch?.phone ?? null, address: firstBranch?.address ?? null, country: tenant.country,
        cuisine: tenant.cuisine, currency: tenant.currency, openingHours: firstBranch?.openingHours ?? [],
      })]
      : []),
    ...structuredData,
  ];

  return (
    <>
      {pageData.map((d, i) => <JsonLd key={i} data={d} />)}
      {handoffLines.length > 0 && (
        <HandoffCartSeed branchId={handoffToken?.branchId ?? activeBranch?.id ?? null} lines={handoffLines} />
      )}
      <Template
      tenant={{
        name: tenant.name,
        logoUrl: tenant.logoUrl,
        coverImageUrl: tenant.coverImageUrl,
        tagline: tenant.tagline,
        cuisine: tenant.cuisine,
        currency: tenant.currency,
        primaryColor: tenant.primaryColor,
      }}
      banners={banners}
      menu={menu}
      branches={branches}
      branchSummaries={branchSummaries}
      activeBranch={activeBranch}
      openState={openState}
      paused={paused}
      orderingEnabled={orderingEnabled}
      slug={slug}
      popularIds={[...popularSet]}
      whatsappNumber={whatsappNumber}
      openLabel={openLabel}
      etaLabel={etaLabel}
      minOrderLabel={minOrderLabel}
      locale={locale}
      initialProductId={focus.productId ?? null}
      initialVariantId={focus.variantId ?? null}
      />
    </>
  );
}

/**
 * Maps a WhatsApp handoff's id-only cart lines onto the published menu,
 * producing the display-ready lines the storefront cart store expects.
 * Unresolvable lines (product unpublished since the chat) are dropped.
 */
function resolveHandoffLines(
  menu: PublishedMenu,
  cart: { productId: string; variantId?: string; quantity: number }[],
): StoreCartLine[] {
  const products = menu.categories.flatMap((c) => c.products);
  const lines: StoreCartLine[] = [];
  for (const l of cart) {
    const p = products.find((x) => x.id === l.productId);
    if (!p) continue;
    const v = l.variantId ? p.variants.find((x) => x.id === l.variantId) : undefined;
    if (l.variantId && !v) continue;
    lines.push({
      productId: p.id,
      variantId: v?.id,
      variantNameEn: v?.nameEn,
      nameEn: p.nameEn,
      nameAr: p.nameAr,
      quantity: l.quantity,
      unitPrice: v?.price ?? p.effectivePrice,
      selectedOptionIds: [],
      modifierSummaryEn: "",
    });
  }
  return lines;
}
