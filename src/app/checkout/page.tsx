import { headers } from "next/headers";
import { currentCustomer } from "@/server/customers/require-customer";
import { isTenantServable, getCheckoutPricing } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { listBranches } from "@/server/branches/service";
import { getBranchOpenState, listSlots, localDateKey } from "@/server/branches/slots";
import { formatSlotLabel } from "@/lib/datetime";
import { getI18n } from "@/lib/i18n/server";
import { LanguageSwitch } from "../_components/storefront/LanguageSwitch";
import { listEnabledOfflineMethods } from "@/server/payments/offline/methods";
import { listRxProductIds } from "@/server/catalog/service";
import { listBundles } from "@/server/catalog/bundles";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { isMethodConfigValid } from "@/server/payments/offline/validation";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { CheckoutForm, type SlotOption } from "./CheckoutForm";
import { ExitOffer } from "./ExitOffer";
import { exitOfferForCheckout } from "@/server/conversion";
import { isEtaActivated } from "@/server/fiscal/enqueue";
import { loadPromotionRules } from "@/server/promotions";

export default async function CheckoutPage({
  searchParams,
}: {
  searchParams: Promise<{ slug?: string; branch?: string }>;
}) {
  const h = await headers();
  const headerSlug = h.get("x-tenant-slug");
  const { slug: querySlug, branch: branchParam } = await searchParams;
  const slug = headerSlug ?? querySlug;
  const { t } = await getI18n();
  if (!slug) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("common.notFound")} />
      </main>
    );
  }

  const tenant = await getRequestTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("store.unavailable")} />
      </main>
    );
  }

  const caps = getCapabilities(tenant.vertical as VerticalId);
  const [branches, pricing, offlineMethods, me, rxProductIds, fiscalEnabled] = await Promise.all([
    listBranches(tenant.id),
    getCheckoutPricing(tenant.id),
    // #174 last AC: a stored row that fails validation is warned about in
    // settings — it must not also be SERVED to customers here.
    listEnabledOfflineMethods(tenant.id).then((ms) =>
      ms.filter((m) => isMethodConfigValid(m, tenant.country)),
    ),
    // Signed-in customers get their contact details prefilled (P2, C3) —
    // checkout itself stays guest-shaped either way.
    currentCustomer(tenant.id),
    // Server-authoritative Rx set (#185): a cart line saved before the
    // requiresPrescription flag existed must still get the upload field.
    // Capability-gated to mirror placeOrder's requiresRxReview.
    caps.pharmacistReview ? listRxProductIds(tenant.id) : Promise.resolve([]),
    // The tax-receipt email field is an ETA feature: only a tenant that files
    // (EG AND activation `active`) asks for it. A non-EG tenant pays no query.
    tenant.country === "EG" ? isEtaActivated(tenant.id) : false,
  ]);
  const bundleProductIds = (await listBundles(tenant.id)).map((b) => b.bundleProductId);
  // No silent fallback: resolve only an explicit ?branch= or the single branch.
  const branch =
    branches.length === 1 ? branches[0] : (branches.find((b) => b.id === branchParam) ?? null);
  if (!branch) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState
          title={t("checkout.chooseBranchTitle")}
          description={t("checkout.chooseBranchBody")}
        />
      </main>
    );
  }

  // Automatic offers for this branch on the web (#225). Coupons are never
  // served with the page; a code is looked up when the shopper enters it.
  const promotionRules = await loadPromotionRules(tenant.id, { channel: "web", branchId: branch.id });
  // Exit or idle offer (#237): off unless the store turned it on, and only
  // while its coupon is live. The page carries the message, never the code —
  // the code is fetched when the offer fires.
  const exitOffer = await exitOfferForCheckout(tenant.id, branch.id);

  const now = new Date();
  const openState = getBranchOpenState(branch, tenant.timezone, now);
  const today = localDateKey(now, tenant.timezone);
  const slots: SlotOption[] = listSlots(branch, tenant.timezone, now).map((d) => ({
    iso: d.toISOString(),
    label: formatSlotLabel(d, tenant.timezone),
    day: localDateKey(d, tenant.timezone) === today ? "Today" : "Tomorrow",
  }));

  return (
    <main className="min-h-screen bg-background px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-md">
        {/* NOTE (deviation from Task 9 brief, see integration note 4): the brief
            renders "Checkout" as a non-heading eyebrow <div> and puts the tenant
            name in the <h1>. That would break the existing e2e assertion
            getByRole("heading", { name: /Checkout/ }) (tests/e2e/ordering.spec.ts).
            To keep that test passing, "Checkout" is the <h1> here and the tenant
            name is a <p> styled as the brief's h1 was. Task 12 may reconcile this
            further when the full e2e suite is rebuilt. */}
        <header className="relative border-b border-border pb-4">
          <LanguageSwitch className="absolute end-0 top-0" />
          <h1 className="eyebrow text-muted-foreground">{t("checkout.title")}</h1>
          <p className="mt-1 font-display text-2xl font-extrabold text-ink">{tenant.name}</p>
          <p className="text-sm text-muted-foreground">{branch.name}</p>
        </header>
        <CheckoutForm
          slug={slug}
          initialName={me?.name ?? ""}
          initialPhone={me?.phone ?? ""}
          initialAddress={me?.defaultAddressText ?? ""}
          initialEmail={fiscalEnabled ? (me?.email ?? "") : ""}
          fiscalEnabled={fiscalEnabled}
          branchId={branch.id}
          branchName={branch.name}
          pricing={pricing}
          currency={tenant.currency}
          openNow={openState.open && branch.isActive && branch.acceptingOrders}
          slots={slots}
          methods={offlineMethods.map((m) => ({
            type: m.type, label: m.label, payToDetail: m.payToDetail, bankName: m.bankName, accountHolder: m.accountHolder,
          }))}
          customer={me ? { id: me.id, name: me.name, email: me.email } : null}
          country={tenant.country}
          rxProductIds={rxProductIds}
          bundleProductIds={bundleProductIds}
          promotionRules={promotionRules}
          timeZone={tenant.timezone}
        />
        {exitOffer && (
          <ExitOffer slug={slug} branchId={branch.id} messageEn={exitOffer.messageEn} messageAr={exitOffer.messageAr} />
        )}
      </div>
    </main>
  );
}
