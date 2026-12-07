import { and, count, gt, notInArray, sql } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { phoneKey } from "@/lib/phone";
import { localDateKey } from "@/server/branches/slots";
import { orders } from "@/server/ordering/schema";
import type { Locale } from "@/lib/i18n";
import { canIssueCheckoutTokens } from "@/server/missed-orders/checkout-token";
import { preparePhoneConfirmation, type PhoneCodeGate } from "./phone-confirmation";
import type { OrderProtection } from "./settings";
import { OrderNotAcceptedError, PhoneOrderLimitError } from "./errors";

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
  if (input.protection.botCheck && input.storefront && looksAutomated(input.storefront, input.protection.minSecondsOnPage, input.now)) {
    throw new OrderNotAcceptedError("bot_suspected");
  }
  if (input.protection.phoneConfirmation && input.storefront) {
    return preparePhoneConfirmation(tenantId, { phone: input.phone, storefront: input.storefront, locale: input.locale, now: input.now });
  }
  return null;
}

/**
 * The bot check (spec §6): the hidden honeypot field was filled; or the
 * submission carries no valid checkout token although this deployment signs
 * them (a script that never loaded the store's checkout page); or it arrived
 * sooner after the page was served than `minSeconds` — timed by the token's
 * own signed issue time, never a client clock.
 */
export function looksAutomated(storefront: StorefrontContext, minSeconds: number, now: Date): boolean {
  if (storefront.honeypot) return true;
  if (!storefront.sessionId || storefront.tokenIssuedAt === null) return canIssueCheckoutTokens();
  return now.getTime() - storefront.tokenIssuedAt < minSeconds * 1000;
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
  const day = localDateKey(input.now, input.timeZone);
  const [row] = await tx.select({ n: count() }).from(orders).where(and(
    // Index-friendly prefilter: no store-local day spans more than this.
    gt(orders.placedAt, new Date(input.now.getTime() - 2 * 24 * 60 * 60 * 1000)),
    sql`(${orders.placedAt} AT TIME ZONE ${input.timeZone})::date = ${day}::date`,
    sql`customer_phone_key(${orders.customerPhone}) = ${key}`,
    notInArray(orders.status, ["cancelled", "rejected"]),
    notInArray(orders.channel, ["pos"]),
  ));
  if ((row?.n ?? 0) >= input.limit) throw new PhoneOrderLimitError(input.limit);
}
