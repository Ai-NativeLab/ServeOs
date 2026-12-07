import { and, count, gt, inArray, notInArray, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { phoneKey, phoneKeySpellings } from "@/lib/phone";
import { localDateKey } from "@/server/branches/slots";
import { orders } from "@/server/ordering/schema";
import type { Locale } from "@/lib/i18n";
import { canIssueCheckoutTokens, checkoutTokenKeySource } from "@/server/missed-orders/checkout-token";
import { preparePhoneConfirmation, type PhoneCodeGate } from "./phone-confirmation";
import { getOrderProtection, type OrderProtection } from "./settings";
import { CheckoutSessionExpiredError, OrderNotAcceptedError, OrderRetryLaterError, PhoneOrderLimitError } from "./errors";
import { RATE_RULES } from "@/server/customers/limits";
import { isWithinLimits, lockRateLimits, recordRateEvent, type RateSubject } from "@/server/customers/rate-limits";

/**
 * What the storefront's order route knows about the request, for the phone
 * code and the bot check (spec §5, §6). Set only by `/api/orders`; the
 * session and its issue time come from the signed checkout token, never the
 * body. Absent on every other caller (WhatsApp, POS, staff).
 */
export type StorefrontContext = {
  /** From a valid checkout token for this store; null without one. */
  sessionId: string | null;
  /**
   * The token's own id (review fix): a silent refresh keeps the session and
   * issues a new token. Absent: the session id stands in for it.
   */
  tokenId?: string | null;
  /** When that token was issued (ms since epoch); null without one. */
  tokenIssuedAt: number | null;
  /** The hidden honeypot field's value. */
  honeypot: string | null;
  /** A code the shopper typed, trimmed. */
  phoneCode: string | null;
  resendPhoneCode: boolean;
  /** The client address, for limits only. */
  ip: string | null;
};

/**
 * Where the store's protection rules apply (spec §1): a shopper's own order on
 * the storefront or the WhatsApp bot. Never a POS sale or replay, and never an
 * order the merchant's staff placed themselves (a missed-order conversion).
 */
export function isProtectedShopperOrder(input: {
  channel?: "web" | "pos" | "whatsapp";
  replay?: unknown;
  cashierUserId?: string;
  audit?: { actorType?: string };
}): boolean {
  const channel = input.channel ?? "web";
  if (channel !== "web" && channel !== "whatsapp") return false;
  if (input.replay || input.cashierUserId) return false;
  return (input.audit?.actorType ?? "customer") === "customer";
}

/**
 * The checks that run before `placeOrder` opens its transaction: the bot
 * check (storefront only), then — storefront only — the phone code's
 * preparation: a typed code is judged here, but a new code is only sent by
 * `placeOrder` once the whole order has been validated. The
 * blocklist and the daily limit are NOT here (review fix): they run inside
 * the order's transaction after the cart is validated, so a junk order is
 * answered by validation whatever the number.
 */
export async function assertShopperMayOrder(tenantId: string, input: {
  phone: string;
  protection: OrderProtection;
  storefront?: StorefrontContext;
  locale: Locale;
  now: Date;
}): Promise<PhoneCodeGate | null> {
  const { storefront, protection } = input;
  // Only a rule that relies on the token counts it: with the bot check and
  // the phone code both off, checkout is exactly as before.
  if (storefront?.sessionId && (protection.botCheck || protection.phoneConfirmation)) {
    await claimCheckoutTokenUse(tenantId, { tokenId: storefront.tokenId ?? storefront.sessionId, ip: storefront.ip, now: input.now });
  }
  const verdict = protection.botCheck && storefront ? botCheckVerdict(storefront, protection.minSecondsOnPage, input.now) : "pass";
  // No checkout page in this browser at all: the neutral refusal (a script
  // learns nothing; nothing can be kept without a session).
  if (verdict === "no_session") throw new OrderNotAcceptedError("bot_suspected");
  // Too fast, or the hidden field is filled (review fix): a real shopper can
  // trip these, so the order is not lost — the checkout keeps their input and
  // asks them to try again in a moment. The attempt is kept as bot_suspected.
  if (verdict === "retry") throw new OrderRetryLaterError();
  if (input.protection.phoneConfirmation && input.storefront) {
    return preparePhoneConfirmation(tenantId, { phone: input.phone, storefront: input.storefront, locale: input.locale, now: input.now });
  }
  return null;
}

/** Order submissions one checkout token may make (review fix). */
export const MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN = RATE_RULES.checkout_token_use[0].max;

/**
 * Records one order submission against the checkout token's own id (review
 * fix): a token from one page load is good for a few submissions — enough
 * for a phone code, a wrong guess or two and a refusal to fix — not for a
 * script's thousand. Past that the checkout starts a new session, whose time
 * floor starts again. A silent refresh issues a new token id at most every
 * 20 minutes, so refreshing cannot mint submissions faster than that.
 * Anonymous, like the capture: bounded by the ledger, no audit event.
 */
async function claimCheckoutTokenUse(tenantId: string, input: { tokenId: string; ip: string | null; now: Date }): Promise<void> {
  const ok = await withTenant(tenantId, async (tx) => {
    await lockRateLimits(tx, tenantId);
    const use: RateSubject = { tenantId, kind: "checkout_token_use", ip: input.ip, target: input.tokenId, customerId: null, now: input.now };
    if (!(await isWithinLimits(tx, use, RATE_RULES.checkout_token_use))) return false;
    await recordRateEvent(tx, use);
    return true;
  });
  if (!ok) throw new CheckoutSessionExpiredError();
}

/**
 * The bot check (spec §6): `no_session` when the submission carries no valid
 * checkout token although this deployment signs them (a script that never
 * loaded the store's checkout page in this browser); `retry` when the hidden
 * field is filled or it arrived sooner after the page was served than
 * `minSeconds` — timed by the token's own signed start time, never a client
 * clock; else `pass`.
 */
export function botCheckVerdict(storefront: StorefrontContext, minSeconds: number, now: Date): "pass" | "no_session" | "retry" {
  if (!storefront.sessionId || storefront.tokenIssuedAt === null) {
    if (canIssueCheckoutTokens()) return "no_session";
    return storefront.honeypot ? "retry" : "pass";
  }
  if (storefront.honeypot) return "retry";
  return now.getTime() - storefront.tokenIssuedAt < minSeconds * 1000 ? "retry" : "pass";
}

/**
 * The daily limit's count, as a query (so its plan can be checked): served by
 * `orders_tenant_phone_placed` on (tenant, customer_phone, placed_at) — the
 * tenant from the row-level policy, the number by its spellings, the two-day
 * prefilter as a range (review fix). `customer_phone_key() = key` stays as the
 * exact check; it cannot be the index condition itself under row-level
 * security (the function is not LEAKPROOF).
 */
export function dailyLimitCountQuery(tx: Tx, input: { key: string; timeZone: string; now: Date }) {
  const day = localDateKey(input.now, input.timeZone);
  return tx.select({ n: count() }).from(orders).where(and(
    // Index-friendly prefilter: no store-local day spans more than this.
    gt(orders.placedAt, new Date(input.now.getTime() - 2 * 24 * 60 * 60 * 1000)),
    sql`(${orders.placedAt} AT TIME ZONE ${input.timeZone})::date = ${day}::date`,
    inArray(orders.customerPhone, phoneKeySpellings(input.key)),
    sql`customer_phone_key(${orders.customerPhone}) = ${input.key}`,
    notInArray(orders.status, ["cancelled", "rejected"]),
    notInArray(orders.channel, ["pos"]),
  ));
}

/**
 * The per-phone daily limit (spec §4). Runs on `placeOrder`'s transaction
 * AFTER its per-tenant advisory lock, which already serialises every order
 * insert of the store — so the count and the insert are one atomic step and
 * two concurrent orders from one number cannot both pass.
 *
 * Counts this store's orders from the same phone key placed on the
 * store-local day of `now` that were not cancelled or rejected (a completed
 * order still counts toward the day). POS sales are not counted.
 */
export async function assertUnderDailyLimit(
  tx: Tx, input: { phone: string; limit: number; timeZone: string; now: Date },
): Promise<void> {
  const key = phoneKey(input.phone);
  if (!key) return;
  const [row] = await dailyLimitCountQuery(tx, { key, timeZone: input.timeZone, now: input.now });
  if ((row?.n ?? 0) >= input.limit) throw new PhoneOrderLimitError(input.limit);
}

export type BotCheckState = "off" | "no_token_secret" | "active";

/**
 * What the settings page says about the bot check (review fix). Without a
 * real checkout token secret the check is weaker than it looks: in production
 * no token is signed at all, so only the hidden field runs; in development the
 * fixed key is in the source, so anyone can mint a token with any start time.
 */
export async function botCheckState(tenantId: string): Promise<BotCheckState> {
  if (!(await getOrderProtection(tenantId)).botCheck) return "off";
  const source = checkoutTokenKeySource();
  return source === "own" || source === "derived" ? "active" : "no_token_secret";
}
