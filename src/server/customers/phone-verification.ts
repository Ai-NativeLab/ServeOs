import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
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
import { OTP_PER_CUSTOMER_HOURLY, OTP_RESEND_COOLDOWN_MS, RATE_WINDOW_MS } from "./limits";
import { customers, customerOtpCodes } from "./schema";
import { customerAudit } from "./self-audit";

/**
 * Confirming a customer's phone number with a one-time code (R7).
 *
 * The code is generated here, stored only as a salted hash, lives ten minutes,
 * and locks after a few wrong guesses. HOW it reaches the customer is the
 * `OtpProvider`'s business — see `@/server/auth/otp` for which channels work
 * today — and the channel is recorded with the verification, because a code
 * that travelled by email does not prove possession of the handset.
 *
 * A code belongs to the number it was issued for: change the number and the
 * code confirms nothing. Asking for a new code retires the previous one.
 */

export type StartPhoneVerificationOptions = {
  /** The language the customer is reading the storefront in. */
  locale: Locale;
  /** Test seams. */
  provider?: OtpProvider;
  now?: Date;
};

export type StartPhoneVerificationResult =
  | { ok: true; channel: OtpChannel; sentTo: string }
  | { ok: false; code: "not_found" | "no_phone" | "already_verified" | "cooldown" | "rate_limited" | "send_failed" };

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

/**
 * Issues a code for the customer's current phone number and sends it.
 * One code a minute and a handful an hour per account; the check and the row
 * that counts toward it share a transaction that holds the customer's row.
 */
export async function startPhoneVerification(
  tenantId: string,
  customerId: string,
  opts: StartPhoneVerificationOptions,
): Promise<StartPhoneVerificationResult> {
  const now = opts.now ?? new Date();
  const provider = opts.provider ?? await resolveOtpProvider(tenantId);
  const code = generateOtpCode();
  const codeHash = await hashOtpCode(code);

  const issued = await withTenant(tenantId, async (tx) => {
    // FOR UPDATE: two requests for one customer take turns, so neither the
    // cooldown nor the hourly cap can be raced past.
    const [customer] = await tx.select().from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.tenantId, tenantId))).limit(1).for("update");
    const [tenant] = await tx.select({ name: tenants.name, country: tenants.country }).from(tenants)
      .where(eq(tenants.id, tenantId)).limit(1);
    if (!customer || !tenant) return { ok: false, code: "not_found" } as const;

    const destination = phoneKey(customer.phone);
    if (!destination) return { ok: false, code: "no_phone" } as const;
    if (customer.phoneVerifiedAt) return { ok: false, code: "already_verified" } as const;

    const mine = eq(customerOtpCodes.customerId, customerId);
    const [latest] = await tx.select({ createdAt: customerOtpCodes.createdAt }).from(customerOtpCodes)
      .where(mine).orderBy(desc(customerOtpCodes.createdAt)).limit(1);
    if (latest && now.getTime() - latest.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS) {
      return { ok: false, code: "cooldown" } as const;
    }
    const [recent] = await tx.select({ n: count() }).from(customerOtpCodes)
      .where(and(mine, gt(customerOtpCodes.createdAt, new Date(now.getTime() - RATE_WINDOW_MS))));
    if ((recent?.n ?? 0) >= OTP_PER_CUSTOMER_HOURLY) return { ok: false, code: "rate_limited" } as const;

    // Only the newest code is live.
    await tx.update(customerOtpCodes).set({ consumedAt: now }).where(and(mine, isNull(customerOtpCodes.consumedAt)));
    const id = randomUUID();
    await tx.insert(customerOtpCodes).values({
      id, tenantId, customerId, channel: provider.channel, destination, codeHash,
      expiresAt: new Date(now.getTime() + OTP_TTL_MS), createdAt: now,
    });
    await recordAuditEvent(customerAudit(tenantId), {
      action: "customer.phone_verification_sent",
      entityType: "customer",
      entityId: customerId,
      summary: `Phone verification code sent by ${provider.channel}`,
      metadata: { channel: provider.channel },
      actorType: "customer",
    }, tx);

    const whatsappId = toWhatsappId(customer.phone, tenant.country);
    return provider.channel === "whatsapp"
      ? { ok: true, id, to: whatsappId, sentTo: maskPhone(whatsappId), storeName: tenant.name } as const
      : { ok: true, id, to: customer.email, sentTo: maskEmail(customer.email), storeName: tenant.name } as const;
  });
  if (!issued.ok) return issued;

  try {
    await provider.send({
      to: issued.to, code, locale: opts.locale, storeName: issued.storeName, ttlMs: OTP_TTL_MS, idempotencyKey: issued.id,
    });
  } catch (e) {
    // Nothing reached the customer: withdraw the code so it neither counts
    // toward their limits nor starts a cooldown. Logged by row id only —
    // never the code, the address or the number.
    await withTenant(tenantId, (tx) => tx.delete(customerOtpCodes).where(eq(customerOtpCodes.id, issued.id)));
    console.error(`[customers] phone verification code not sent (code ${issued.id}, ${provider.channel}): ${e instanceof Error ? e.message : "unknown error"}`);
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
  opts: { now?: Date } = {},
): Promise<ConfirmPhoneVerificationResult> {
  const now = opts.now ?? new Date();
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
      await recordAuditEvent(customerAudit(tenantId), {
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
    // Belt and braces with the lock above: the write itself only lands on a
    // row that still holds the number the code was issued for.
    const [marked] = await tx.update(customers).set({ phoneVerifiedAt: now, phoneVerifiedVia: live.channel })
      .where(and(
        eq(customers.id, customerId), eq(customers.tenantId, tenantId),
        sql`customer_phone_key(${customers.phone}) = ${live.destination}`,
      ))
      .returning({ id: customers.id });
    if (!marked) return { ok: false, code: "no_code" } as const;
    await recordAuditEvent(customerAudit(tenantId), {
      action: "customer.phone_verified",
      entityType: "customer",
      entityId: customerId,
      summary: `Phone number verified by a code sent over ${live.channel}`,
      metadata: { channel: live.channel },
      actorType: "customer",
    }, tx);
    return { ok: true } as const;
  });
}
