"use server";
import { getI18n } from "@/lib/i18n/server";
import type { MessageKey } from "@/lib/i18n";
import { currentCustomer } from "@/server/customers/require-customer";
import { requestBackInStock, unsubscribeBackInStock } from "@/server/stock-alerts/service";
import { storefrontOrigin, storefrontTenantFromHost } from "./storefront-host";

/** The address a signed-in customer with a VERIFIED email will be written to, or null. */
export async function backInStockAccountEmailAction(): Promise<string | null> {
  const tenant = await storefrontTenantFromHost();
  if (!tenant) return null;
  const customer = await currentCustomer(tenant.id);
  return customer?.emailVerifiedAt ? customer.email : null;
}

const ERRORS: Record<string, MessageKey> = {
  invalid_email: "stockAlert.errInvalidEmail",
  in_stock: "stockAlert.errInStock",
  rate_limited: "stockAlert.errRateLimited",
  too_many_open: "stockAlert.errRateLimited",
  not_found: "stockAlert.errNotFound",
};

/** "Tell me when it's back" from a product sheet. The store comes from the host, never the form. */
export async function requestBackInStockAction(
  productId: string, _prev: { ok?: boolean; error?: string } | undefined, formData: FormData,
): Promise<{ ok?: boolean; error?: string }> {
  const { t, locale } = await getI18n();
  const tenant = await storefrontTenantFromHost();
  if (!tenant) return { error: t("stockAlert.errNotFound") };
  const customer = await currentCustomer(tenant.id);
  const res = await requestBackInStock(tenant.id, {
    productId,
    email: String(formData.get("email") ?? ""),
    locale,
    customer,
  }, await storefrontOrigin());
  return res.ok ? { ok: true } : { error: t(ERRORS[res.code]) };
}

/** Confirms an unsubscribe from the link in a back-in-stock email (a POST, so link scanners do nothing). */
export async function unsubscribeBackInStockAction(
  _prev: { done?: boolean; error?: string } | undefined, formData: FormData,
): Promise<{ done?: boolean; error?: string }> {
  const { t } = await getI18n();
  const tenant = await storefrontTenantFromHost();
  if (!tenant) return { error: t("stockAlert.unsub.invalid") };
  const res = await unsubscribeBackInStock(tenant.id, String(formData.get("token") ?? ""), await storefrontOrigin());
  return res.ok ? { done: true } : { error: t("stockAlert.unsub.invalid") };
}
