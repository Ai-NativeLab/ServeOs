import { headers } from "next/headers";
import { quantityTiersByProduct } from "./_components/storefront/quantity-tiers";
import type { StorefrontConversion } from "./_components/storefront/conversion";
import { crossSellMap, getConversionSettings, lowStockBadges } from "@/server/conversion";
import { offerEndsByProduct } from "@/lib/urgency";
import { loadPromotionRules } from "@/server/promotions";
import { liveFreeDeliveryThreshold } from "@/lib/promotions";
import { notFound } from "next/navigation";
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
import { HandoffCartSeed } from "./_components/storefront/HandoffCartSeed";
import type { PublishedMenu } from "@/server/catalog/schema";
import type { CartLine as StoreCartLine } from "./_components/cart";
import { RestaurantStorefront } from "./_components/storefront/templates/RestaurantStorefront";
import { RetailStorefront } from "./_components/storefront/templates/RetailStorefront";
import { PharmacyStorefront } from "./_components/storefront/templates/PharmacyStorefront";
import { TimberStorefront } from "./_components/storefront/templates/TimberStorefront";
import { EmptyState } from "@/components/dashboard/EmptyState";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ branch?: string; handoff?: string }>;
}) {
  const h = await headers();
  const surface = h.get("x-surface");
  const slug = h.get("x-tenant-slug");
  const locale = h.get("x-locale") === "ar" ? "ar" : "en";
  const { t, tn, money } = createI18n(locale);

  if (surface === "storefront" && slug) {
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

    const { branch: branchId, handoff } = await searchParams;

    // A WhatsApp cart handed to the storefront. Redeemed server-side,
    // single-use, and scoped by RLS to THIS host's tenant — a token minted for
    // another tenant returns null here rather than rendering their cart under
    // our brand. The tenant comes from the host header, never from the token.
    const handoffToken = handoff ? await redeemHandoff(tenant.id, handoff) : null;

    const [banners, menu, branches, orderingEnabled, whatsappNumber, popularSet] = await Promise.all([
      getActiveBanners(tenant.id),
      getPublishedMenu(tenant.id, branchId),
      listBranches(tenant.id),
      hasFeature(tenant.id, "online_ordering"),
      getWhatsappNumber(tenant.id),
      getPopularProductIds(tenant.id),
    ]);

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
    // The cart's free-delivery progress bar (#225): the lowest automatic
    // free-delivery threshold live now on the web for this branch.
    const webRules = activeBranch ? await loadPromotionRules(tenant.id, { channel: "web", branchId: activeBranch.id }) : [];
    const ruleCtx = activeBranch ? { now, timeZone: tenant.timezone, channel: "web" as const, branchId: activeBranch.id } : null;
    const freeDeliveryThreshold = ruleCtx ? liveFreeDeliveryThreshold(webRules, ruleCtx) : null;
    // Conversion tools (#237): live quantity-offer tiers per product.
    const conversionSettings = await getConversionSettings(tenant.id);
    const { urgency } = conversionSettings;
    const conversion: StorefrontConversion = {
      quantityTiers: ruleCtx ? quantityTiersByProduct(webRules, ruleCtx) : {},
      crossSell: await crossSellMap(tenant.id, { oftenBoughtTogether: conversionSettings.crossSell.oftenBoughtTogether, now }),
      // Honest urgency (#237 §6): every figure is a real record; all off by default.
      // Low or not — the count only when the store chose to show counts.
      lowStock: await lowStockBadges(tenant.id, { threshold: urgency.lowStockThreshold, showCount: urgency.lowStockShowCount }),
      offerEnds: urgency.countdown && ruleCtx
        ? offerEndsByProduct(webRules, ruleCtx, menu.categories.flatMap((c) => c.products.map((p) => p.id)))
        : {},
      recentOrders: urgency.recentOrders,
    };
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

    return (
      <>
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
        slug={slug!}
        popularIds={[...popularSet]}
        whatsappNumber={whatsappNumber}
        openLabel={openLabel}
        etaLabel={etaLabel}
        minOrderLabel={minOrderLabel}
        locale={locale}
        freeDeliveryThreshold={freeDeliveryThreshold}
        conversion={conversion}
        />
      </>
    );
  }

  // Marketing lives at src/app/(marketing)/[lang]; the proxy rewrites the
  // marketing host's "/" to "/ar", so this route only ever serves storefronts.
  notFound();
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
