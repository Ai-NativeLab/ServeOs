import { and, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { phoneKey, toWhatsappId } from "@/lib/phone";
import type { Locale } from "@/lib/i18n";
import { tenants } from "@/server/tenancy/schema";
import {
  WhatsAppOtpProvider, configuredOtpChannel, generateOtpCode, hashOtpCode, verifyOtpCode,
  OTP_MAX_ATTEMPTS, OTP_TTL_MS, type OtpProvider,
} from "@/server/auth/otp";
import { CloudApiProvider } from "@/server/whatsapp/cloud-api-provider";
import { whatsappAccounts } from "@/server/whatsapp/schema";
import { RATE_RULES, OTP_RESEND_COOLDOWN_MS } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";
import { canIssueCheckoutTokens } from "@/server/missed-orders/checkout-token";
import { checkoutPhoneCodes, type CheckoutPhoneCode } from "./schema";
import { getOrderProtection } from "./settings";
import {
  CheckoutSessionExpiredError, PhoneCodeInvalidError, PhoneCodeLockedError, PhoneCodeRateLimitedError,
  PhoneCodeSendFailedError, PhoneConfirmationRequiredError,
} from "./errors";
import type { StorefrontContext } from "./enforce";

/**
 * Phone confirmation at checkout (G6, #236, spec §5): when the store switched
 * it on and a WhatsApp sender is ready, a storefront order is placed only
 * after the shopper types the 6-digit code sent to the order's phone.
 *
 * WHATSAPP ONLY, NEVER EMAIL. A code emailed to an inbox proves the inbox,
 * not the handset, so there is no fallback: without a WhatsApp sender the
 * switch is not effective and orders are accepted without a code (stated on
 * the settings page). On this base the sender waits on WhatsApp connect (R3):
 * `OTP_CHANNEL=whatsapp` and an active linked number are needed, and a first
 * message outside Meta's 24-hour window needs an approved template.
 *
 * The anonymous code issue writes no audit event (like the missed-order
 * capture: a stranger's request must not grow the hash-chained audit trail);
 * it is bounded by the rate ledger instead.
 */

/** How long a confirmed code keeps a checkout session's phone confirmed. */
export const CONFIRMATION_VALID_MS = 30 * 60_000;
/** Codes are deleted a day after they are issued. */
export const CHECKOUT_CODE_RETENTION_MS = 24 * 60 * 60_000;
const STORE_TARGET = "checkout-phone-code:store";
const STORE_WINDOW_MS = 60 * 60_000;

/** The delivery seam. An object so tests can replace `resolve`. */
export const checkoutCodeSender = {
  /** The store's WhatsApp code sender, or null when none is ready. Never an email provider. */
  async resolve(tenantId: string): Promise<OtpProvider | null> {
    if (configuredOtpChannel() !== "whatsapp") return null;
    // whatsapp_accounts is a control-plane table (no RLS); the tenant filter is the scope.
    const [sender] = await db.select().from(whatsappAccounts)
      .where(and(eq(whatsappAccounts.tenantId, tenantId), eq(whatsappAccounts.status, "active"))).limit(1);
    return sender ? new WhatsAppOtpProvider(new CloudApiProvider(), sender) : null;
  },
};

export type PhoneConfirmationState = "off" | "waiting_on_whatsapp" | "tokens_unavailable" | "active";

/** What the settings page says about the switch. */
export async function phoneConfirmationState(tenantId: string): Promise<PhoneConfirmationState> {
  if (!(await getOrderProtection(tenantId)).phoneConfirmation) return "off";
  if (!(await checkoutCodeSender.resolve(tenantId))) return "waiting_on_whatsapp";
  if (!canIssueCheckoutTokens()) return "tokens_unavailable";
  return "active";
}

const mask = (key: string) => `•••• ${key.slice(-4)}`;

/**
 * What `placeOrder` needs to ask for a code once the order has passed every
 * other check: the sender and who the code is for. Only `preparePhoneConfirmation`
 * makes one; only `sendPhoneCode` uses it.
 */
export type PhoneCodeGate = {
  sender: OtpProvider;
  tenantId: string;
  sessionId: string;
  key: string;
  phone: string;
  latest: CheckoutPhoneCode | null;
  storefront: StorefrontContext;
  locale: Locale;
  now: Date;
};

/**
 * Thrown inside `placeOrder`'s transaction, right before the order would be
 * inserted, when the phone still needs a code: the transaction rolls back and
 * `placeOrder` sends the code outside it. Never reaches a caller.
 */
export class PhoneCodeNeededSignal extends Error {
  constructor() {
    super("phone code needed");
    this.name = "PhoneCodeNeededSignal";
  }
}

/**
 * Runs before `placeOrder` opens its transaction, for a storefront order of a
 * store with the switch on. Returns null when no code is needed (the switch is
 * not effective, or this session already confirmed this phone, or the code
 * typed is right). Judges a typed code. Otherwise returns the gate — and NO
 * code is sent yet (review fix): `placeOrder` validates the whole order first
 * (cart, prices, stock, area, minimum, blocklist, daily limit) and only then
 * calls `sendPhoneCode`, so an order that could not be placed never costs a
 * message.
 */
export async function preparePhoneConfirmation(
  tenantId: string,
  input: { phone: string; storefront: StorefrontContext; locale: Locale; now: Date },
): Promise<PhoneCodeGate | null> {
  const sender = await checkoutCodeSender.resolve(tenantId);
  if (!sender || !canIssueCheckoutTokens()) return null; // not effective (spec §5): fail-open, stated
  const { storefront, now } = input;
  if (!storefront.sessionId) throw new CheckoutSessionExpiredError();
  const sessionId = storefront.sessionId;
  const key = phoneKey(input.phone);
  const scope = and(eq(checkoutPhoneCodes.sessionId, sessionId), eq(checkoutPhoneCodes.phoneKey, key));

  const { confirmed, latest } = await withTenant(tenantId, async (tx) => {
    const [ok] = await tx.select({ id: checkoutPhoneCodes.id }).from(checkoutPhoneCodes)
      .where(and(scope, gt(checkoutPhoneCodes.confirmedAt, new Date(now.getTime() - CONFIRMATION_VALID_MS)))).limit(1);
    const [last] = await tx.select().from(checkoutPhoneCodes)
      .where(and(scope, isNull(checkoutPhoneCodes.confirmedAt))).orderBy(desc(checkoutPhoneCodes.createdAt)).limit(1);
    return { confirmed: Boolean(ok), latest: last ?? null };
  });
  if (confirmed) return null;

  if (storefront.phoneCode && !storefront.resendPhoneCode && latest) {
    const live = latest.expiresAt > now && latest.attempts < OTP_MAX_ATTEMPTS;
    if (!live) throw new PhoneCodeLockedError();
    // The attempt is counted BEFORE the guess is judged, atomically, so
    // parallel guesses cannot exceed the limit.
    const [counted] = await withTenant(tenantId, (tx) => tx.update(checkoutPhoneCodes)
      .set({ attempts: sql`${checkoutPhoneCodes.attempts} + 1` })
      .where(and(eq(checkoutPhoneCodes.id, latest.id), lt(checkoutPhoneCodes.attempts, OTP_MAX_ATTEMPTS), isNull(checkoutPhoneCodes.confirmedAt)))
      .returning({ attempts: checkoutPhoneCodes.attempts }));
    if (!counted) throw new PhoneCodeLockedError();
    if (await verifyOtpCode(storefront.phoneCode, latest.codeHash)) {
      await withTenant(tenantId, (tx) => tx.update(checkoutPhoneCodes).set({ confirmedAt: now }).where(eq(checkoutPhoneCodes.id, latest.id)));
      return null;
    }
    if (counted.attempts >= OTP_MAX_ATTEMPTS) throw new PhoneCodeLockedError();
    throw new PhoneCodeInvalidError();
  }

  return { sender, tenantId, sessionId, key, phone: input.phone, latest, storefront, locale: input.locale, now };
}

/**
 * Asks for the code once the order passed every other check. Always throws:
 * `PhoneConfirmationRequiredError` when a code is on its way (a new one, or a
 * live one a plain re-submit or an early resend does not replace), or the
 * reason none could be sent.
 */
export async function sendPhoneCode(gate: PhoneCodeGate): Promise<never> {
  const { sender, tenantId, sessionId, key, latest, storefront, now } = gate;
  const live = latest !== null && latest.expiresAt > now && latest.attempts < OTP_MAX_ATTEMPTS;
  // A live code is already on its way: a plain re-submit does not send
  // another, and a resend waits out the cooldown.
  if (live && (!storefront.resendPhoneCode || now.getTime() - latest.createdAt.getTime() < OTP_RESEND_COOLDOWN_MS)) {
    throw new PhoneConfirmationRequiredError(mask(key));
  }

  const issued = await issueCode(tenantId, { sessionId, tokenId: storefront.tokenId ?? sessionId, key, ip: storefront.ip, now });
  const [store] = await db.select({ name: tenants.name, country: tenants.country }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  try {
    await sender.send({
      to: toWhatsappId(gate.phone, store?.country ?? "EG"), code: issued.code, locale: gate.locale,
      storeName: store?.name ?? "", ttlMs: OTP_TTL_MS, idempotencyKey: `checkout-code:${issued.id}`,
    });
  } catch (e) {
    console.error("checkout phone code send failed", { tenantId, error: e });
    // The code never left (review fix): delete it, so the next submit sends
    // one instead of saying one is on its way. The limits still count it.
    await withTenant(tenantId, (tx) => tx.delete(checkoutPhoneCodes).where(eq(checkoutPhoneCodes.id, issued.id)));
    throw new PhoneCodeSendFailedError();
  }
  throw new PhoneConfirmationRequiredError(mask(key));
}

/**
 * Whether one more code may be sent, under the store's rate lock (spec §5,
 * review fixes). In order:
 *
 *  1. per checkout token (3) and per checkout session (5): what one page load
 *     can make the store send, however often it refreshes its token;
 *  2. a session's FIRST code to a number is what the number's own allowance
 *     counts (5 an hour, 10 a day; 10 first codes an hour per address) — a
 *     session's resends are bounded by (1) and never use up the number;
 *  3. one address may start at most 2 of a number's sessions an hour, so a
 *     single client cannot use up a shopper's allowance and lock them out;
 *  4. the store-wide hourly allowance: past it, only a first code from an
 *     address that has had none this hour is sent — a flood from a few
 *     addresses cannot crowd out shoppers still waiting for their first code.
 *
 * Records every counted event on success. False when any rule says no.
 */
async function claimSendAllowance(
  tx: Tx, tenantId: string, input: { sessionId: string; tokenId: string; key: string; ip: string | null; now: Date },
): Promise<boolean> {
  const subject = (kind: RateSubject["kind"], target: string, ip: string | null = input.ip): RateSubject =>
    ({ tenantId, kind, ip, target, customerId: null, now: input.now });
  const byToken = subject("checkout_phone_code_token", input.tokenId);
  const bySession = subject("checkout_phone_code_session", input.sessionId);
  const sessionPhone = subject("checkout_phone_code_session_phone", `${input.sessionId}|${input.key}`);
  const byPhone = subject("checkout_phone_code", input.key);
  const byPair = subject("checkout_phone_code_pair", `${input.key}|${input.ip ?? "-"}`);
  const byStore = subject("checkout_phone_code_store", STORE_TARGET);

  await lockRateLimits(tx, tenantId);
  if (!(await isWithinLimits(tx, byToken, RATE_RULES.checkout_phone_code_token))) return false;
  if (!(await isWithinLimits(tx, bySession, RATE_RULES.checkout_phone_code_session))) return false;
  const first = await isWithinLimits(tx, sessionPhone, RATE_RULES.checkout_phone_code_session_phone);
  if (first) {
    if (!(await isWithinLimits(tx, byPhone, RATE_RULES.checkout_phone_code))) return false;
    if (!(await isWithinLimits(tx, byPair, RATE_RULES.checkout_phone_code_pair))) return false;
  }
  if (!(await isWithinLimits(tx, byStore, RATE_RULES.checkout_phone_code_store))) {
    const newcomer = first && input.ip !== null && await isWithinLimits(tx, byStore, [{ by: "ip", windowMs: STORE_WINDOW_MS, max: 1 }]);
    if (!newcomer) return false;
  }
  for (const s of first ? [byToken, bySession, sessionPhone, byPhone, byPair, byStore] : [byToken, bySession, byStore]) {
    await recordRateEvent(tx, s);
  }
  return true;
}

/** Stores a new code for this session and phone (retiring earlier unconfirmed ones), within the limits. */
async function issueCode(
  tenantId: string, input: { sessionId: string; tokenId: string; key: string; ip: string | null; now: Date },
): Promise<{ id: string; code: string }> {
  const code = generateOtpCode();
  const codeHash = await hashOtpCode(code);
  const id = await withTenant(tenantId, async (tx) => {
    if (!(await claimSendAllowance(tx, tenantId, input))) return null;
    await tx.delete(checkoutPhoneCodes).where(and(
      eq(checkoutPhoneCodes.sessionId, input.sessionId), eq(checkoutPhoneCodes.phoneKey, input.key), isNull(checkoutPhoneCodes.confirmedAt),
    ));
    const [row] = await tx.insert(checkoutPhoneCodes).values({
      tenantId, sessionId: input.sessionId, phoneKey: input.key, codeHash,
      expiresAt: new Date(input.now.getTime() + OTP_TTL_MS), createdAt: input.now,
    }).returning({ id: checkoutPhoneCodes.id });
    return row.id;
  });
  if (!id) throw new PhoneCodeRateLimitedError();
  return { id, code };
}

/** Deletes codes older than a day, store by store (FORCE RLS). Returns how many. */
export async function purgeCheckoutPhoneCodes(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - CHECKOUT_CODE_RETENTION_MS);
  let deleted = 0;
  const stores = await db.select({ id: tenants.id }).from(tenants);
  for (const store of stores) {
    deleted += await withTenant(store.id, async (tx) =>
      (await tx.delete(checkoutPhoneCodes).where(lt(checkoutPhoneCodes.createdAt, before)).returning({ id: checkoutPhoneCodes.id })).length);
  }
  return deleted;
}
