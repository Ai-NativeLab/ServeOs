import Link from "next/link";
import { headers } from "next/headers";
import { isTenantServable } from "@/server/tenancy";
import { getRequestTenantBySlug } from "@/server/tenancy/request-tenant";
import { currentCustomer } from "@/server/customers/require-customer";
import { listCustomerOrders } from "@/server/customers/service";
import { hasLivePhoneCode } from "@/server/customers";
import { orderStatusMeta, shopperStatusKey } from "@/lib/order-status";
import { getI18n } from "@/lib/i18n/server";
import type { I18n, MessageKey } from "@/lib/i18n";
import { LanguageSwitch } from "../_components/storefront/LanguageSwitch";
import { AccountForms } from "./AccountForms";
import { ProfileForm } from "./ProfileForm";
import { VerificationPanel } from "./VerificationPanel";
import { customerSignOutAction } from "./actions";

/** The storefront account page — tenant from the host, like every other
 *  storefront surface. Signed out: login/register. Signed in: profile + orders. */
export default async function AccountPage() {
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  const i18n = await getI18n();
  const { t } = i18n;
  if (h.get("x-surface") !== "storefront" || !slug) {
    return (
      <main className="grid min-h-screen place-items-center bg-background p-6 text-sm text-muted-foreground">
        {t("account.wrongHost")}
      </main>
    );
  }
  const tenant = await getRequestTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) {
    return <main className="grid min-h-screen place-items-center bg-background p-6 text-sm text-muted-foreground">{t("account.notFound")}</main>;
  }

  const me = await currentCustomer(tenant.id);
  // A code they asked for and have not entered yet: keep the code box on screen.
  const phoneCheck = me?.phoneVerifiedAt ? "verified" : me?.phoneConfirmedAt ? "confirmed" : "none";
  const phoneCodePending = me !== null && phoneCheck === "none" && (await hasLivePhoneCode(tenant.id, me.id));

  return (
    <main className="min-h-screen bg-background text-foreground">
      <header className="flex h-14 items-center justify-between border-b bg-card px-4">
        <Link href="/" className="font-display text-base font-bold tracking-tight text-ink">{tenant.name}</Link>
        <div className="flex items-center gap-2">
          <LanguageSwitch />
          {me && (
            <form action={customerSignOutAction}>
              <button className="rounded-md border border-border px-3 py-1.5 text-sm text-muted-foreground hover:bg-secondary">
                {t("account.signOut")}
              </button>
            </form>
          )}
        </div>
      </header>

      <div className="mx-auto max-w-2xl p-4 md:p-6">
        {!me ? (
          <>
            <h1 className="mb-1 text-center font-display text-xl font-bold text-ink">{t("account.title")}</h1>
            <p className="mb-6 text-center text-sm text-muted-foreground">
              {t("account.intro")}
            </p>
            <AccountForms />
          </>
        ) : (
          <div className="space-y-8">
            <section>
              <h2 className="eyebrow mb-3 text-primary-ink">{t("account.profile")}</h2>
              <ProfileForm name={me.name} phone={me.phone} defaultAddressText={me.defaultAddressText} />
            </section>

            <section>
              <h2 className="eyebrow mb-3 text-primary-ink">{t("account.verification")}</h2>
              <VerificationPanel
                email={me.email}
                emailVerified={me.emailVerifiedAt !== null}
                phone={me.phone}
                phoneCheck={phoneCheck}
                phoneCodePending={phoneCodePending}
              />
            </section>

            <section>
              <h2 className="eyebrow mb-3 text-primary-ink">{t("account.yourOrders")}</h2>
              <OrderList tenantId={tenant.id} customerId={me.id} currency={tenant.currency} i18n={i18n} />
            </section>
          </div>
        )}
      </div>
    </main>
  );
}

async function OrderList({ tenantId, customerId, currency, i18n }: { tenantId: string; customerId: string; currency: string; i18n: I18n }) {
  const { t, money, locale } = i18n;
  const orders = await listCustomerOrders(tenantId, customerId);
  if (orders.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("account.noOrders")}</p>;
  }
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {orders.map((o) => {
        const meta = orderStatusMeta(o.status);
        return (
          <li key={o.id} className="flex items-center justify-between gap-3 px-4 py-3">
            <div>
              <Link href={`/order/${o.statusToken}`} className="font-medium text-ink hover:underline">
                {t("account.orderLink", { number: o.orderNumber })}
              </Link>
              <div className="text-xs text-muted-foreground">
                {o.placedAt.toLocaleDateString(locale === "ar" ? "ar-EG-u-nu-latn" : undefined)} · {t(`account.fulfillment.${o.fulfillmentType}` as MessageKey)}
              </div>
            </div>
            <div className="flex items-center gap-3">
              <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${meta.badgeClass}`}>{t(shopperStatusKey(o.status, o.fulfillmentType) ?? (`status.${o.status}` as MessageKey))}</span>
              <span className="font-mono text-sm text-ink">{locale === "ar" ? money(Number(o.total), currency) : Number(o.total).toFixed(2)}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
