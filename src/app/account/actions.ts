"use server";
import { headers, cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { isValidCustomerPhone, getPhoneFormatHint } from "@/lib/phone";
import {
  registerCustomer, authenticateCustomer, createCustomerSession,
  invalidateCustomerSession, CustomerAuthError,
} from "@/server/customers/service";
import { CUSTOMER_COOKIE, currentCustomer } from "@/server/customers/require-customer";
import { withTenant } from "@/db/with-tenant";
import { customers } from "@/server/customers/schema";
import { eq, and } from "drizzle-orm";
import { getI18n } from "@/lib/i18n/server";

/** Tenant always resolves from the storefront host — never from a form field. */
async function storefrontTenant() {
  const h = await headers();
  if (h.get("x-surface") !== "storefront") return null;
  const slug = h.get("x-tenant-slug");
  if (!slug) return null;
  const tenant = await getTenantBySlug(slug);
  return tenant && isTenantServable(tenant) ? tenant : null;
}

async function storefrontTenantId(): Promise<string | null> {
  return (await storefrontTenant())?.id ?? null;
}

/** Phone validation against the tenant's country, with a localized hint (#187 review). */
async function validateCustomerPhone(phone: string): Promise<string | null> {
  const tenant = await storefrontTenant();
  if (!isValidCustomerPhone(phone, tenant?.country)) {
    const { t, locale } = await getI18n();
    return t("account.errPhone", { hint: getPhoneFormatHint(tenant?.country, locale) });
  }
  return null;
}

async function setSessionCookie(token: string): Promise<void> {
  (await cookies()).set(CUSTOMER_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production",
    path: "/", maxAge: 30 * 24 * 60 * 60,
  });
}

export async function customerRegisterAction(
  _prev: { error?: string } | undefined,
  formData: FormData,
): Promise<{ error?: string }> {
  const { t, locale } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const phone = String(formData.get("phone") ?? "").trim();
  if (!name || !email) return { error: t("account.errNameEmail") };
  if (password.length < 8) return { error: t("account.errPasswordShort") };
  if (phone) {
    const phoneError = await validateCustomerPhone(phone);
    if (phoneError) return { error: phoneError };
  }

  try {
    const customer = await registerCustomer(tenantId, { name, email, password, phone: phone || undefined });
    const h = await headers();
    await setSessionCookie(await createCustomerSession(tenantId, customer.id, h.get("user-agent") ?? undefined));
  } catch (e) {
    // The service's messages are English. The one a customer can act on —
    // the address is taken — is translated; anything else is the generic line.
    if (e instanceof Error && e.message === "An account with this email already exists") {
      return { error: t("account.errEmailExists") };
    }
    return { error: locale === "en" && e instanceof Error ? e.message : t("account.errRegistration") };
  }
  revalidatePath("/account");
  return {};
}

export async function customerLoginAction(
  _prev: { error?: string } | undefined,
  formData: FormData,
): Promise<{ error?: string }> {
  const { t } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  try {
    const customer = await authenticateCustomer(tenantId, email, password);
    const h = await headers();
    await setSessionCookie(await createCustomerSession(tenantId, customer.id, h.get("user-agent") ?? undefined));
  } catch (e) {
    if (e instanceof CustomerAuthError) return { error: t("account.errCredentials") };
    throw e;
  }
  revalidatePath("/account");
  return {};
}

export async function customerSignOutAction(): Promise<void> {
  const tenantId = await storefrontTenantId();
  const jar = await cookies();
  const token = jar.get(CUSTOMER_COOKIE)?.value;
  if (tenantId && token) await invalidateCustomerSession(tenantId, token);
  jar.delete(CUSTOMER_COOKIE);
  revalidatePath("/account");
}

export async function customerUpdateProfileAction(
  _prev: { error?: string; saved?: boolean } | undefined,
  formData: FormData,
): Promise<{ error?: string; saved?: boolean }> {
  const { t } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const me = await currentCustomer(tenantId);
  if (!me) return { error: t("account.errSignInFirst") };

  const name = String(formData.get("name") ?? "").trim();
  const phone = String(formData.get("phone") ?? "").trim();
  const defaultAddressText = String(formData.get("defaultAddressText") ?? "").trim();
  if (!name) return { error: t("account.errNameRequired") };
  if (phone) {
    const phoneError = await validateCustomerPhone(phone);
    if (phoneError) return { error: phoneError };
  }

  await withTenant(tenantId, (tx) => tx.update(customers)
    .set({ name, phone: phone || null, defaultAddressText: defaultAddressText || null })
    .where(and(eq(customers.id, me.id), eq(customers.tenantId, tenantId))));
  revalidatePath("/account");
  return { saved: true };
}
