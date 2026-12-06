/**
 * The offline methods a merchant can configure — every non-cash value of the
 * order `payment_method` enum (see paymentMethodEnum in @/server/ordering/schema).
 * `cash` is the always-available COD default and isn't configured here.
 *
 * This list and that enum must agree: a type offered here that an order cannot
 * carry would be saved, shown at checkout, and then silently placed as cash.
 * `bank` was exactly that until the enum gained it (R4);
 * `method-types.test.ts` now fails if the two drift apart again.
 *
 * Lives in its own module (not the "use server" actions file) because a "use server"
 * file may only export async functions.
 */
export const ORDER_METHOD_TYPES = ["instapay", "vodafone_cash", "mobile_wallet", "bank"] as const;

export type OrderMethodType = (typeof ORDER_METHOD_TYPES)[number];

export const ORDER_METHOD_LABELS: Record<OrderMethodType, string> = {
  instapay: "InstaPay",
  vodafone_cash: "Vodafone Cash",
  mobile_wallet: "Mobile Wallet",
  bank: "Bank transfer",
};
