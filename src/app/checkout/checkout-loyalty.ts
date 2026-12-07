import { getCustomerLoyalty } from "@/server/loyalty/service";
import type { LoyaltyRules } from "@/lib/loyalty";

/** What the checkout needs to offer "use my credit / points" (G13). */
export type CheckoutLoyalty = { rules: LoyaltyRules; creditMinor: number; points: number };

/**
 * A signed-in customer's spendable balances for one store — null when the
 * store runs no programme, nobody is signed in, or the account's phone is not
 * verified (the balance is the handset's, loyalty spec §2).
 *
 * NOT a server action on purpose: it takes ids, so it must only ever be
 * called with a tenant and customer the caller resolved itself.
 */
export async function loadCheckoutLoyalty(tenantId: string, customerId: string | null | undefined): Promise<CheckoutLoyalty | null> {
  if (!customerId) return null;
  const l = await getCustomerLoyalty(tenantId, customerId);
  if (!l || !l.phoneVerified || !l.balance) return null;
  return { rules: l.rules, creditMinor: Math.max(0, l.balance.creditMinor), points: Math.max(0, l.balance.points) };
}
