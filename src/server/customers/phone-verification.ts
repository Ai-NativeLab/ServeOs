import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import type { Locale } from "@/lib/i18n";
import { phoneKey, toWhatsappId } from "@/lib/phone";
import { recordAuditEvent } from "@/server/audit/service";
import {
  EmailOtpProvider, WhatsAppOtpProvider, configuredOtpChannel,
  generateOtpCode, hashOtpCode, verifyOtpCode, OTP_MAX_ATTEMPTS, OTP_TTL_MS,
  type OtpChannel, type OtpProvider,
} from "@/server/auth/otp";
import { tenants } from "@/server/tenancy/schema";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import { OTP_RESEND_COOLDOWN_MS, RATE_RULES } from "./limits";
import { isWithinLimits, lastAttemptAt, lockRateLimits, recordRateEvent, type RateSubject } from "./rate-limits";
import { customers, customerOtpCodes, type Customer } from "./schema";
import { customerAudit, type RequestOrigin } from "./self-audit";
import { recordSendFailure } from "./send-failures";

/**
 * Checking a customer's phone number with a one-time code (R7).
 *
 * The code is generated here, stored only as a salted hash, lives ten minutes,
 * and locks after a few wrong guesses. HOW it reaches the customer is the
 * `OtpProvider`'s business, and it decides WHAT a correct code proves:
 *
 *   - sent to the NUMBER (WhatsApp)  → `phoneVerifiedAt`: proof of the handset.
 *   - sent to the account's EMAIL    → `phoneConfirmedAt`: the account holder
 *     says the number is theirs. The code never touched the phone, so this is
 *     recorded as the weaker thing it is, in its own column, and nothing that
 *     needs a trusted number may read it.
 *
 * Either way the account's email must be verified first. An emailed code to
 * an unverified address would prove nothing at all, and a WhatsApp code from
 * an account nobody has vouched for is a way to make the store message a
 * stranger's phone.
 *
 * Limits (`./limits`): a pause between two codes and an hourly cap per
 * account, a cap per NUMBER across every account that claims it, and a cap per
 * client address. A code belongs to the number it was issued for; asking for a
 * new one retires the previous one.
 */

export type StartPhoneVerificationOptions = RequestOrigin & {
  /** The language the customer is reading the storefront in. */
  locale: Locale;
  /** Test seams. */
  provider?: OtpProvider;
  now?: Date;
};

type StartRefusal = "not_found" | "no_phone" | "email_unverified" | "already_verified" | "cooldown" | "rate_limited";

export type StartPhoneVerificationResult =
  | { ok: true; channel: OtpChannel; sentTo: string }
  | { ok: false; code: StartRefusal | "send_failed" };

/** "a•••@x.com" — enough to recognise the inbox, not enough to learn it. */
function maskEmail(email: string): string {
  const at = email.indexOf("@");
  return at < 1 ? "•••" : `${email[0]}•••${email.slice(at)}`;
}

/** "•••• 5678" */
const maskPhone = (digits: string) => `•••• ${digits.slice(-4)}`;

/**
 * The delivery channel configuration selects for this store.
 *
 * Email unless `OTP_CHANNEL=whatsapp` — and even then only when the store has
 * an active linked WhatsApp number to send from, since the provider seam
 * sends from an account. With the switch on and no number linked the code
 * still goes out, by email. A platform-owned sender for stores without their
 * own number does not exist yet; that is a separate package (R3).
 */
export async function resolveOtpProvider(tenantId: string): Promise<OtpProvider> {
  if (configuredOtpChannel() === "whatsapp") {
    // whatsapp_accounts is a control-plane table (no RLS); the tenant filter is the scope.
    const [sender] = await db.select().from(whatsappAccounts)
      .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active"))).limit(1);
    if (sender) return new WhatsAppOtpProvider(new CloudApiProvider(), sender);
  }
  return new EmailOtpProvider();
}

type Eligible = { ok: true; customer: Customer; storeName: string; country: string; attempt: RateSubject };

/**
 * Everything that can refuse a code, cheapest first, with no side effects.
 * Run once before the slow hashing and again, under lock, before the write.
 */
async function eligibility(
  tx: Tx, tenantId: string, customerId: string, channel: OtpChannel, ip: string | null, now: Date, lock: boolean,
): Promise<Eligible | { ok: false; code: StartRefusal }> {
  const query = tx.select().from(customers)
    .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1);
  // Locked for the write pass: two requests for one customer take turns.
  const [customer] = lock ? await query.for("update") : await query;
  const [tenant] = await tx.select({ name: tenants.name, country: tenants.country }).from(tenants)
    .where(eq(tenants.id, tenantId)).limit(1);
  if (!customer || !tenant) return { ok: false, code: "not_found" };

  const destination = phoneKey(customer.phone);
  if (!destination) return { ok: false, code: "no_phone" };
  if (!customer.emailVerifiedAt) return { ok: false, code: "email_unverified" };
  // A number the holder confirmed by email can still be VERIFIED on WhatsApp;
  // the reverse adds nothing.
  const done = channel === "whatsapp" ? customer.phoneVerifiedAt : customer.phoneVerifiedAt ?? customer.phoneConfirmedAt;
  if (done) return { ok: false, code: "already_verified" };

  const last = await lastAttemptAt(tx, customerId, "phone_code");
  if (last && now.getTime() - last.getTime() < OTP_RESEND_COOLDOWN_MS) return { ok: false, code: "cooldown" };
  const attempt: RateSubject = { tenantId, kind: "phone_code", ip, target: destination, customerId, now };
  if (!(await isWithinLimits(tx, attempt, RATE_RULES.phone_code))) return { ok: false, code: "rate_limited" };

  return { ok: true, customer, storeName: tenant.name, country: tenant.country, attempt };
}

/** Issues a code for the customer's current phone number and sends it. */
export async function startPhoneVerification(
  tenantId: string,
  customerId: string,
  opts: StartPhoneVerificationOptions,
): Promise<StartPhoneVerificationResult> {
  const now = opts.now ?? new Date();
  const origin: RequestOrigin = { ip: opts.ip, userAgent: opts.userAgent };
  const provider = opts.provider ?? await resolveOtpProvider(tenantId);

  // Refusals are decided BEFORE the code is hashed: scrypt is deliberately
  // slow, and a request that is going to be refused should cost nothing.
  const early = await withTenant(tenantId, (tx) => eligibility(tx, tenantId, customerId, provider.channel, opts.ip, now, false));
  if (!early.ok) return early;

  const code = generateOtpCode();
  const codeHash = await hashOtpCode(code);

  const issued = await withTenant(tenantId, async (tx) => {
    await lockRateLimits(tx, tenantId);
    // Asked again now that the lock is held — the first answer could be stale.
    const allowed = await eligibility(tx, tenantId, customerId, provider.channel, opts.ip, now, true);
    if (!allowed.ok) return allowed;
    // Counted now, and it stays counted if the send fails.
    await recordRateEvent(tx, allowed.attempt);

    // Only the newest code is live.
    await tx.update(customerOtpCodes).set({ consumedAt: now })
      .where(and(eq(customerOtpCodes.customerId, customerId), isNull(customerOtpCodes.consumedAt)));
    const id = randomUUID();
    await tx.insert(customerOtpCodes).values({
      id, tenantId, customerId, channel: provider.channel, destination: allowed.attempt.target!, codeHash,
      expiresAt: new Date(now.getTime() + OTP_TTL_MS), createdAt: now,
    });
    await recordAuditEvent(customerAudit(tenantId, origin), {
      action: "customer.phone_verification_sent",
      entityType: "customer",
      entityId: customerId,
      summary: `Phone verification code sent by ${provider.channel}`,
      metadata: { channel: provider.channel },
      actorType: "customer",
    }, tx);

    const whatsappId = toWhatsappId(allowed.customer.phone, allowed.country);
    return provider.channel === "whatsapp"
      ? { ok: true, id, to: whatsappId, sentTo: maskPhone(whatsappId), storeName: allowed.storeName } as const
      : { ok: true, id, to: allowed.customer.email, sentTo: maskEmail(allowed.customer.email), storeName: allowed.storeName } as const;
  });
  if (!issued.ok) return issued;

  try {
    await provider.send({
      to: issued.to, code, locale: opts.locale, storeName: issued.storeName, ttlMs: OTP_TTL_MS, idempotencyKey: issued.id,
    });
  } catch (error) {
    // Nobody received this code, so it must not exist. The attempt stays
    // counted: a failing provider is not a way round the pause or the caps.
    await withTenant(tenantId, (tx) => tx.delete(customerOtpCodes).where(eq(customerOtpCodes.id, issued.id)));
    await recordSendFailure(tenantId, { customerId, what: "phone_code", channel: provider.channel, error, origin, now });
    return { ok: false, code: "send_failed" };
  }
  return { ok: true, channel: provider.channel, sentTo: issued.sentTo };
}

/**
 * Whether the customer has a code waiting to be entered — so the account page
 * can keep showing the code box after they leave to read the message and come
 * back. Says nothing about the code itself.
 */
export async function hasLivePhoneCode(tenantId: string, customerId: string, now: Date = new Date()): Promise<boolean> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select({ destination: customerOtpCodes.destination, attempts: customerOtpCodes.attempts, phone: customers.phone })
      .from(customerOtpCodes)
      .innerJoin(customers, eq(customers.id, customerOtpCodes.customerId))
      .where(and(eq(customerOtpCodes.customerId, customerId), isNull(customerOtpCodes.consumedAt), gt(customerOtpCodes.expiresAt, now)))
      .orderBy(desc(customerOtpCodes.createdAt)).limit(1);
    return row !== undefined && row.attempts < OTP_MAX_ATTEMPTS && row.destination === phoneKey(row.phone);
  });
}

export type ConfirmPhoneVerificationResult =
  | { ok: true }
  | { ok: false; code: "no_code" | "invalid_code" | "too_many_attempts" };

/**
 * Checks a submitted code against the customer's live one and, if it matches,
 * marks the number verified. Every outcome RETURNS rather than throws, so the
 * wrong-guess counter commits with the refusal it belongs to.
 */
export async function confirmPhoneVerification(
  tenantId: string,
  customerId: string,
  code: string,
  opts: Partial<RequestOrigin> & { now?: Date } = {},
): Promise<ConfirmPhoneVerificationResult> {
  const now = opts.now ?? new Date();
  const origin: RequestOrigin = { ip: opts.ip ?? null, userAgent: opts.userAgent };
  return withTenant(tenantId, async (tx) => {
    // The customer row is LOCKED for the whole check. A profile save takes the
    // same lock, so the number cannot change between "this code is for the
    // number on file" and "mark the number on file verified".
    const [customer] = await tx.select({ phone: customers.phone }).from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1).for("update");
    // Row-locked: concurrent guesses at one code are counted one at a time.
    const [live] = await tx.select().from(customerOtpCodes)
      .where(and(eq(customerOtpCodes.customerId, customerId), isNull(customerOtpCodes.consumedAt), gt(customerOtpCodes.expiresAt, now)))
      .orderBy(desc(customerOtpCodes.createdAt)).limit(1).for("update");
    if (!customer || !live || live.destination !== phoneKey(customer.phone)) return { ok: false, code: "no_code" } as const;
    if (live.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, code: "too_many_attempts" } as const;

    // Counted before it is checked: a guess costs an attempt whatever happens next.
    await tx.update(customerOtpCodes).set({ attempts: sql`${customerOtpCodes.attempts} + 1` }).where(eq(customerOtpCodes.id, live.id));

    if (!(await verifyOtpCode(code.trim(), live.codeHash))) {
      await recordAuditEvent(customerAudit(tenantId, origin), {
        action: "customer.phone_verification_failed",
        entityType: "customer",
        entityId: customerId,
        summary: "Wrong phone verification code entered",
        metadata: { attempt: live.attempts + 1, of: OTP_MAX_ATTEMPTS },
        actorType: "customer",
      }, tx);
      return { ok: false, code: "invalid_code" } as const;
    }

    await tx.update(customerOtpCodes).set({ consumedAt: now }).where(eq(customerOtpCodes.id, live.id));
    // WHICH fact a correct code establishes depends on where it was sent.
    // Only a code that reached the number itself proves the handset.
    const proved = live.channel === "whatsapp" ? { phoneVerifiedAt: now } : { phoneConfirmedAt: now };
    // Belt and braces with the lock above: the write itself only lands on a
    // row that still holds the number the code was issued for.
    const [marked] = await tx.update(customers).set(proved)
      .where(and(
        eq(customers.id, customerId), eq(customers.tenantId, tenantId),
        sql`customer_phone_key(${customers.phone}) = ${live.destination}`,
      ))
      .returning({ id: customers.id });
    if (!marked) return { ok: false, code: "no_code" } as const;
    await recordAuditEvent(customerAudit(tenantId, origin), live.channel === "whatsapp"
      ? {
          action: "customer.phone_verified",
          entityType: "customer",
          entityId: customerId,
          summary: "Phone number verified by a code sent to the number on WhatsApp",
          metadata: { channel: live.channel },
          actorType: "customer",
        }
      : {
          action: "customer.phone_confirmed",
          entityType: "customer",
          entityId: customerId,
          summary: "Phone number confirmed by the account holder with an emailed code (not proof of the handset)",
          metadata: { channel: live.channel },
          actorType: "customer",
        }, tx);
    return { ok: true } as const;
  });
}
