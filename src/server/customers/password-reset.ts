import { and, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { Locale } from "@/lib/i18n";
import { storePrimaryUrl } from "@/server/domains/primary-url";
import { hashPassword } from "@/server/auth/password";
import { recordAuditEvent } from "@/server/audit/service";
import { activeEmailProvider, defaultSender, type EmailProvider } from "@/server/email";
import { tenants } from "@/server/tenancy/schema";
import { passwordResetEmail } from "./emails";
import { PASSWORD_RESET_TTL_MS, RATE_RULES } from "./limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "./rate-limits";
import { customers, customerSessions } from "./schema";
import { customerAudit, type RequestOrigin } from "./self-audit";
import { recordSendFailure } from "./send-failures";
import {
  consumeCustomerToken, discardCustomerToken, findCustomerToken, issueCustomerToken, retireCustomerTokens,
} from "./tokens";

const normalizeEmail = (email: string) => email.trim().toLowerCase();

/** The same minimum the registration form enforces. */
export const MIN_PASSWORD_LENGTH = 8;

export type PasswordResetRequestOptions = RequestOrigin & {
  /** The language the customer is reading the storefront in. */
  locale: Locale;
  /** Test seams. */
  provider?: EmailProvider;
  now?: Date;
};

/**
 * Mails a reset link to the account with this email at this store, if there
 * is one. Resolves the same way whether or not there is, whether or not a
 * limit was hit, and whether or not the email could be sent — the caller
 * learns nothing about which addresses have accounts.
 *
 * Limits (`./limits`): per address per hour and day, so nobody can flood a
 * mailbox, and per client address across all accounts, so one visitor cannot
 * mail the whole customer list. The attempt is counted when it is allowed and
 * stays counted if the send then fails.
 *
 * The customer's EARLIER link is retired only once the new email has been
 * accepted for delivery. Until then it is the only link they hold, and a
 * provider failure must not leave them with none.
 */
export async function requestPasswordReset(
  tenantId: string,
  email: string,
  opts: PasswordResetRequestOptions,
): Promise<void> {
  const now = opts.now ?? new Date();
  const origin: RequestOrigin = { ip: opts.ip, userAgent: opts.userAgent };

  const issued = await withTenant(tenantId, async (tx) => {
    const [customer] = await tx.select({ id: customers.id, email: customers.email, status: customers.status }).from(customers)
      .where(and(eq(customers.tenantId, tenantId), eq(customers.email, normalizeEmail(email)))).limit(1);
    if (!customer || customer.status !== "active") return null;
    const [tenant] = await tx.select({
      name: tenants.name, slug: tenants.slug, customDomain: tenants.customDomain, customDomainLive: tenants.customDomainLive,
    }).from(tenants)
      .where(eq(tenants.id, tenantId)).limit(1);
    if (!tenant) return null;

    await lockRateLimits(tx, tenantId);
    const attempt: RateSubject = { tenantId, kind: "password_reset", ip: opts.ip, target: customer.email, customerId: customer.id, now };
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.password_reset))) return null;
    await recordRateEvent(tx, attempt);

    const token = await issueCustomerToken(tx, {
      tenantId, customerId: customer.id, purpose: "password_reset", ttlMs: PASSWORD_RESET_TTL_MS, now,
    });
    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.password_reset_requested",
      entityType: "customer",
      entityId: customer.id,
      summary: "Password reset link requested",
      actorType: "customer",
    }, tx);
    return { token, customerId: customer.id, to: customer.email, tenant };
  });
  if (!issued) return;

  // The link's host comes from configuration and the store's own slug — never
  // from the request, whose Host header the requester controls.
  const link = storePrimaryUrl(issued.tenant, `/account/reset?token=${issued.token.raw}`);
  const message = passwordResetEmail(opts.locale, { storeName: issued.tenant.name, link, ttlMs: PASSWORD_RESET_TTL_MS });
  try {
    await (opts.provider ?? activeEmailProvider()).send({
      from: defaultSender(), to: issued.to, subject: message.subject, html: message.html,
      idempotencyKey: issued.token.id,
    });
  } catch (error) {
    // Nobody received this link, so it must not exist; the earlier one stays
    // live. The failure goes to the audit trail and the platform, not to the
    // requester, whose answer is the same as ever.
    await withTenant(tenantId, (tx) => discardCustomerToken(tx, issued.token.id));
    await recordSendFailure(tenantId, { customerId: issued.customerId, what: "password_reset_email", channel: "email", error, origin, now });
    return;
  }
  // Delivered to the provider: from here only the newest link works.
  await withTenant(tenantId, (tx) => retireCustomerTokens(tx, issued.customerId, "password_reset", now, issued.token.id));
}

export type PasswordResetResult = { ok: true } | { ok: false; code: "invalid_token" | "weak_password" };

/** Whether a reset link can still be used — for showing the form or "this link has expired". */
export async function isPasswordResetTokenUsable(tenantId: string, token: string, now: Date = new Date()): Promise<boolean> {
  return withTenant(tenantId, async (tx) => (await findCustomerToken(tx, "password_reset", token, now)) !== null);
}

/**
 * Sets a new password for the account the reset link belongs to, and ends
 * every session that account has — whoever knew the old password, or held a
 * signed-in browser, is out.
 */
export async function resetPasswordWithToken(
  tenantId: string,
  token: string,
  newPassword: string,
  opts: Partial<RequestOrigin> & { now?: Date } = {},
): Promise<PasswordResetResult> {
  const now = opts.now ?? new Date();
  if (newPassword.length < MIN_PASSWORD_LENGTH) return { ok: false, code: "weak_password" };
  // Checked before hashing: scrypt is deliberately slow, and a stranger with a
  // made-up link should not be able to spend it on the server's CPU.
  if (!(await isPasswordResetTokenUsable(tenantId, token, now))) return { ok: false, code: "invalid_token" };
  const passwordHash = await hashPassword(newPassword);

  return withTenant(tenantId, async (tx) => {
    const spent = await consumeCustomerToken(tx, "password_reset", token, now);
    if (!spent) return { ok: false, code: "invalid_token" } as const;

    const [customer] = await tx.update(customers)
      // The link arrived at the account's mailbox, so using it proves the
      // mailbox as well as any verification link would.
      .set({ passwordHash, emailVerifiedAt: sql`coalesce(${customers.emailVerifiedAt}, ${now})` })
      .where(and(eq(customers.id, spent.customerId), eq(customers.tenantId, tenantId), eq(customers.status, "active")))
      .returning({ id: customers.id });
    // A disabled account does not get back in through its inbox. Returning
    // here still commits the spent token, which is the right outcome.
    if (!customer) return { ok: false, code: "invalid_token" } as const;

    await tx.delete(customerSessions).where(eq(customerSessions.customerId, customer.id));
    await retireCustomerTokens(tx, customer.id, "password_reset", now);
    await recordAuditEvent(customerAudit(tenantId, { ip: opts.ip ?? null, userAgent: opts.userAgent }), {
      action: "customer.password_reset",
      entityType: "customer",
      entityId: customer.id,
      summary: "Password reset by emailed link; all sessions ended",
      actorType: "customer",
    }, tx);
    return { ok: true } as const;
  });
}
