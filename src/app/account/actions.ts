"use server";
import { headers, cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { isValidCustomerPhone, getPhoneFormatHint } from "@/lib/phone";
import {
  registerCustomer, authenticateCustomer, createCustomerSession,
  invalidateCustomerSession, updateCustomerProfile, CustomerAuthError,
  requestPasswordReset, resetPasswordWithToken,
  sendEmailVerification, verifyEmailWithToken,
  startPhoneVerification, confirmPhoneVerification,
  PASSWORD_RESET_TTL_MS,
} from "@/server/customers";
import { CUSTOMER_COOKIE, currentCustomer } from "@/server/customers/require-customer";
import { OTP_TTL_MS } from "@/server/auth/otp";
import { formatDuration } from "@/server/email/layout";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { getI18n } from "@/lib/i18n/server";
import type { MessageKey } from "@/lib/i18n";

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

  let customerId: string;
  const h = await headers();
  try {
    const customer = await registerCustomer(tenantId, { name, email, password, phone: phone || undefined });
    customerId = customer.id;
    await setSessionCookie(await createCustomerSession(tenantId, customer.id, h.get("user-agent") ?? undefined));
  } catch (e) {
    // The service's messages are English. The one a customer can act on —
    // the address is taken — is translated; anything else is the generic line.
    if (e instanceof Error && e.message === "An account with this email already exists") {
      return { error: t("account.errEmailExists") };
    }
    return { error: locale === "en" && e instanceof Error ? e.message : t("account.errRegistration") };
  }
  // The confirmation email goes out AFTER the response: the account is usable
  // immediately, and a slow or failing mail provider must not hold up — let
  // alone fail — a registration that has already succeeded.
  const ip = headersFingerprint(h).ip;
  after(async () => {
    await sendEmailVerification(tenantId, customerId, { ip, locale });
  });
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

  await updateCustomerProfile(tenantId, me.id, { name, phone: phone || null, defaultAddressText: defaultAddressText || null });
  revalidatePath("/account");
  return { saved: true };
}

// ── account recovery ─────────────────────────────────────────────────────────

/**
 * "Forgot your password?" — asks for a reset link.
 *
 * The answer is the same sentence for every address, and it is returned BEFORE
 * anything looks the address up: the lookup, the token and the email all run
 * after the response. So neither the wording nor the response time says
 * whether an account exists, whether a limit was hit, or whether mail is up.
 */
export async function customerRequestPasswordResetAction(
  _prev: { error?: string; message?: string } | undefined,
  formData: FormData,
): Promise<{ error?: string; message?: string }> {
  const i18n = await getI18n();
  const { t, locale } = i18n;
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const email = String(formData.get("email") ?? "").trim();
  if (!email) return { error: t("account.errEmailRequired") };

  const ip = headersFingerprint(await headers()).ip;
  after(async () => {
    await requestPasswordReset(tenantId, email, { ip, locale });
  });
  return { message: t("account.forgot.sent", { duration: formatDuration(i18n, PASSWORD_RESET_TTL_MS) }) };
}

/** The form behind a reset link: sets the new password and ends every session. */
export async function customerResetPasswordAction(
  _prev: { error?: string; done?: boolean } | undefined,
  formData: FormData,
): Promise<{ error?: string; done?: boolean }> {
  const { t } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const token = String(formData.get("token") ?? "");
  const password = String(formData.get("password") ?? "");

  const result = await resetPasswordWithToken(tenantId, token, password);
  if (!result.ok) {
    return { error: t(result.code === "weak_password" ? "account.errPasswordShort" : "account.reset.invalid") };
  }
  // This browser may itself hold a session the reset just ended.
  (await cookies()).delete(CUSTOMER_COOKIE);
  revalidatePath("/account");
  return { done: true };
}

// ── verification ─────────────────────────────────────────────────────────────

/** The button behind a confirmation link. A click, not a page load: mail
 *  scanners and link previews fetch URLs, and they must not confirm anything. */
export async function customerVerifyEmailAction(
  _prev: { error?: string; done?: boolean } | undefined,
  formData: FormData,
): Promise<{ error?: string; done?: boolean }> {
  const { t } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };

  const result = await verifyEmailWithToken(tenantId, String(formData.get("token") ?? ""));
  if (!result.ok) return { error: t("account.verify.invalid") };
  revalidatePath("/account");
  return { done: true };
}

const SEND_ERRORS: Record<string, MessageKey> = {
  already_verified: "account.errAlreadyVerified",
  rate_limited: "account.errTooManyRequests",
  cooldown: "account.errCodeWait",
  no_phone: "account.phoneMissing",
  send_failed: "account.errSendFailed",
  not_found: "account.errSignInFirst",
};

/** The signed-in customer asks for the confirmation email again. */
export async function customerResendVerificationAction(): Promise<{ error?: string; message?: string }> {
  const { t, locale } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const me = await currentCustomer(tenantId);
  if (!me) return { error: t("account.errSignInFirst") };

  const result = await sendEmailVerification(tenantId, me.id, { ip: headersFingerprint(await headers()).ip, locale });
  if (!result.ok) return { error: t(SEND_ERRORS[result.code]) };
  return { message: t("account.verificationSent") };
}

/** The signed-in customer asks for a code to confirm their phone number. */
export async function customerStartPhoneVerificationAction(): Promise<{ error?: string; message?: string }> {
  const i18n = await getI18n();
  const { t, locale } = i18n;
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const me = await currentCustomer(tenantId);
  if (!me) return { error: t("account.errSignInFirst") };

  const result = await startPhoneVerification(tenantId, me.id, { locale });
  if (!result.ok) return { error: t(SEND_ERRORS[result.code]) };
  return {
    message: t(result.channel === "whatsapp" ? "account.phoneCodeSentWhatsapp" : "account.phoneCodeSentEmail", {
      destination: result.sentTo, duration: formatDuration(i18n, OTP_TTL_MS),
    }),
  };
}

const CODE_ERRORS: Record<string, MessageKey> = {
  invalid_code: "account.errCodeInvalid",
  no_code: "account.errCodeExpired",
  too_many_attempts: "account.errCodeLocked",
};

/** The signed-in customer enters the code they were sent. */
export async function customerConfirmPhoneAction(
  _prev: { error?: string; done?: boolean } | undefined,
  formData: FormData,
): Promise<{ error?: string; done?: boolean }> {
  const { t } = await getI18n();
  const tenantId = await storefrontTenantId();
  if (!tenantId) return { error: t("account.errWrongHost") };
  const me = await currentCustomer(tenantId);
  if (!me) return { error: t("account.errSignInFirst") };

  const result = await confirmPhoneVerification(tenantId, me.id, String(formData.get("code") ?? ""));
  if (!result.ok) return { error: t(CODE_ERRORS[result.code]) };
  revalidatePath("/account");
  return { done: true };
}
