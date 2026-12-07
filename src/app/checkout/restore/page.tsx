import { headers } from "next/headers";
import { getI18n } from "@/lib/i18n/server";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { isTenantServable } from "@/server/tenancy";
import { findByRestoreToken } from "@/server/missed-orders";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { RestoreCart } from "./RestoreCart";

/** `/checkout/restore?t=…` (G5, #228): the cart link from a missed-order follow-up. */
export default async function RestorePage({ searchParams }: { searchParams: Promise<{ t?: string; slug?: string }> }) {
  const { t: token, slug: querySlug } = await searchParams;
  const slug = (await headers()).get("x-tenant-slug") ?? querySlug;
  const { t } = await getI18n();
  const tenant = slug ? await getRequestTenantBySlug(slug) : null;
  const missed = tenant && isTenantServable(tenant) && token ? await findByRestoreToken(tenant.id, token.slice(0, 128)) : null;
  if (!missed || !missed.branchId || !token) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6">
        <EmptyState title={t("restore.expiredTitle")} description={t("restore.expiredBody")} />
      </main>
    );
  }
  const lines = missed.cart.map((l) => ({
    productId: l.productId, variantId: l.variantId, nameEn: l.nameEn, nameAr: l.nameAr, quantity: l.quantity,
    unitPrice: l.unitPrice, selectedOptionIds: l.selectedOptionIds, modifierSummaryEn: "", dimensions: l.dimensions,
  }));
  return (
    <main className="min-h-screen bg-background px-4 py-8 sm:px-6">
      <div className="mx-auto max-w-md">
        <RestoreCart
          token={token}
          branchId={missed.branchId}
          lines={lines}
          customer={{ name: missed.customerName ?? "", phone: missed.phone, address: missed.formValues.addressText ?? "" }}
        />
      </div>
    </main>
  );
}
