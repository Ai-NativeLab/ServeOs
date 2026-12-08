import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { Locale } from "@/lib/i18n";
import { storePrimaryUrl } from "@/server/domains/primary-url";
import { recordAuditEvent } from "@/server/audit/service";
import { activeEmailProvider, defaultSender, type EmailProvider } from "@/server/email";
import { tenants } from "@/server/tenancy/schema";
import { emailVerificationEmail } from "./emails";
import { EMAIL_VERIFICATION_TTL_MS, RATE_RULES } from "./limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "./rate-limits";
import { customers } from "./schema";
import { customerAudit, type RequestOrigin } from "./self-audit";
import { recordSendFailure } from "./send-failures";
import {
  consumeCustomerToken, discardCustomerToken, findCustomerToken, issueCustomerToken, retireCustomerTokens,
} from "./tokens";

export type SendVerificationOptions = RequestOrigin & {
  /** The language the customer is reading the storefront in. */
  locale: Locale;
  /** Test seams. */
  provider?: EmailProvider;
  now?: Date;
};

export type SendVerificationResult =
  | { ok: true }
  | { ok: false; code: "not_found" | "already_verified" | "rate_limited" | "send_failed" };

/**
 * Mails the customer a link that confirms their email address. Sent once at
 * registration and again whenever the signed-in customer asks from their
 * account page; the account works the same either way.
 *
 * Anyone can register with anyone's address, so the address — not just the
 * account — is what the limits protect: per address per hour and day, and per
 * client address across accounts (`./limits`). An attempt is counted when it
 * is allowed and stays counted if the send fails; the earlier link is retired
 * only once the new email has been accepted for delivery.
 *
 * The caller already knows who the customer is, so unlike a password-reset
 * request this one says what happened.
 */
export async function sendEmailVerification(
  tenantId: string,
  customerId: string,
  opts: SendVerificationOptions,
): Promise<SendVerificationResult> {
  const now = opts.now ?? new Date();
  const origin: RequestOrigin = { ip: opts.ip, userAgent: opts.userAgent };

  const issued = await withTenant(tenantId, async (tx) => {
    const [customer] = await tx.select({ id: customers.id, email: customers.email, emailVerifiedAt: customers.emailVerifiedAt })
      .from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1);
    const [tenant] = await tx.select({
      name: tenants.name, slug: tenants.slug, customDomain: tenants.customDomain, customDomainLive: tenants.customDomainLive,
    }).from(tenants)
      .where(eq(tenants.id, tenantId)).limit(1);
    if (!customer || !tenant) return { ok: false, code: "not_found" } as const;
    if (customer.emailVerifiedAt) return { ok: false, code: "already_verified" } as const;

    await lockRateLimits(tx, tenantId);
    const attempt: RateSubject = { tenantId, kind: "email_verification", ip: opts.ip, target: customer.email, customerId: customer.id, now };
    if (!(await isWithinLimits(tx, attempt, RATE_RULES.email_verification))) return { ok: false, code: "rate_limited" } as const;
    await recordRateEvent(tx, attempt);

    const token = await issueCustomerToken(tx, {
      tenantId, customerId: customer.id, purpose: "email_verification", ttlMs: EMAIL_VERIFICATION_TTL_MS, now,
    });
    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.email_verification_sent",
      entityType: "customer",
      entityId: customer.id,
      summary: "Email verification link sent",
      actorType: "customer",
    }, tx);
    return { ok: true, token, to: customer.email, tenant } as const;
  });
  if (!issued.ok) return issued;

  const link = storePrimaryUrl(issued.tenant, `/account/verify?token=${issued.token.raw}`);
  const message = emailVerificationEmail(opts.locale, { storeName: issued.tenant.name, link, ttlMs: EMAIL_VERIFICATION_TTL_MS });
  try {
    await (opts.provider ?? activeEmailProvider()).send({
      from: defaultSender(), to: issued.to, subject: message.subject, html: message.html,
      idempotencyKey: issued.token.id,
    });
  } catch (error) {
    // Nobody received this link, so it must not exist; the earlier one stays live.
    await withTenant(tenantId, (tx) => discardCustomerToken(tx, issued.token.id));
    await recordSendFailure(tenantId, { customerId, what: "verification_email", channel: "email", error, origin, now });
    return { ok: false, code: "send_failed" };
  }
  // Delivered to the provider: from here only the newest link works.
  await withTenant(tenantId, (tx) => retireCustomerTokens(tx, customerId, "email_verification", now, issued.token.id));
  return { ok: true };
}

/** Whether a verification link can still be used — for showing the confirm button or "this link has expired". */
export async function isEmailVerificationTokenUsable(tenantId: string, token: string, now: Date = new Date()): Promise<boolean> {
  return withTenant(tenantId, async (tx) => (await findCustomerToken(tx, "email_verification", token, now)) !== null);
}

export type VerifyEmailResult = { ok: true } | { ok: false; code: "invalid_token" };

/** Marks the email address verified for the account the link belongs to. */
export async function verifyEmailWithToken(
  tenantId: string,
  token: string,
  opts: Partial<RequestOrigin> & { now?: Date } = {},
): Promise<VerifyEmailResult> {
  const now = opts.now ?? new Date();
  return withTenant(tenantId, async (tx) => {
    const spent = await consumeCustomerToken(tx, "email_verification", token, now);
    if (!spent) return { ok: false, code: "invalid_token" } as const;
    await tx.update(customers).set({ emailVerifiedAt: now })
      .where(and(eq(customers.id, spent.customerId), eq(customers.tenantId, tenantId)));
    await recordAuditEvent(customerAudit(tenantId, { ip: opts.ip ?? null, userAgent: opts.userAgent }), {
      action: "customer.email_verified",
      entityType: "customer",
      entityId: spent.customerId,
      summary: "Email address verified by emailed link",
      actorType: "customer",
    }, tx);
    return { ok: true } as const;
  });
}
