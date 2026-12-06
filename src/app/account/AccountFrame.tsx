import Link from "next/link";
import { headers } from "next/headers";
import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { getI18n } from "@/lib/i18n/server";
import { LanguageSwitch } from "../_components/storefront/LanguageSwitch";

/** The store this account page belongs to — always from the host, like every
 *  storefront surface — or null when the page was opened anywhere else. */
export async function accountTenant() {
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  if (h.get("x-surface") !== "storefront" || !slug) return null;
  const tenant = await getRequestTenantBySlug(slug);
  return tenant && isTenantServable(tenant) ? tenant : null;
}

/**
 * The frame around the small single-purpose account pages (forgot password,
 * reset, confirm email): the store's name, the language switch, one centred
 * column. Renders the "accounts live on each shop's own site" line instead
 * when there is no store to belong to.
 */
export async function AccountFrame({ title, intro, children }: {
  title: string; intro?: string; children: React.ReactNode;
}) {
  const { t } = await getI18n();
  const tenant = await accountTenant();
  if (!tenant) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6 text-sm text-muted-foreground">
        {t("account.wrongHost")}
      </main>
    );
  }
  return (
    <main className="min-h-screen bg-background text-foreground">
      <header className="flex h-14 items-center justify-between border-b bg-card px-4">
        <Link href="/" className="font-display text-base font-bold tracking-tight text-ink">{tenant.name}</Link>
        <LanguageSwitch />
      </header>
      <div className="mx-auto max-w-sm p-4 md:p-6">
        <h1 className="mb-1 text-center font-display text-xl font-bold text-ink">{title}</h1>
        {intro && <p className="mb-6 text-center text-sm text-muted-foreground">{intro}</p>}
        {children}
      </div>
    </main>
  );
}
