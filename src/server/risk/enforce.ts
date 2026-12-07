import { findBlockedPhone } from "./blocklist";
import { OrderNotAcceptedError } from "./errors";

/**
 * What the storefront's order route knows about the request, for the phone
 * code and the bot check (spec §5, §6). Set only by `/api/orders`; the
 * session and its issue time come from the signed checkout token, never the
 * body. Absent on every other caller (WhatsApp, POS, staff).
 */
export type StorefrontContext = {
  /** From a valid checkout token for this store; null without one. */
  sessionId: string | null;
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
 * The checks that run before `placeOrder` opens its transaction. Today: the
 * blocklist. Throws the neutral `OrderNotAcceptedError` for a blocked number.
 */
export async function assertShopperMayOrder(tenantId: string, input: { phone: string }): Promise<void> {
  if (await findBlockedPhone(tenantId, input.phone)) throw new OrderNotAcceptedError("blocked_phone");
}
