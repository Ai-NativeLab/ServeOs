import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getI18n } from "@/lib/i18n/server";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { isTenantServable } from "@/server/tenancy";
import { findByRestoreToken } from "@/server/missed-orders";
import { EmptyState } from "@/components/dashboard/EmptyState";

/**
 * `/checkout/restore?t=…` (G5, #228): the cart link from a missed-order
 * follow-up. A valid link opens the store's checkout with the cart and the
 * shopper's details rendered by the server (`/checkout?restore=…`); nothing
 * is written to this browser's storage (review fix).
 */
export default async function RestorePage({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const { t: token } = await searchParams;
  const slug = (await headers()).get("x-tenant-slug");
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
  redirect(`/checkout?branch=${encodeURIComponent(missed.branchId)}&restore=${encodeURIComponent(token.slice(0, 128))}`);
}
