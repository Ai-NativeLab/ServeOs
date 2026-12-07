import { eq } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { customers } from "@/server/customers/schema";

/**
 * The trade-account discount (P4, decision T5): a flat percentage off the
 * gross items subtotal, for a trade-approved customer on a vertical with trade
 * accounts. A guest (no customer) never gets one.
 *
 * ONE implementation for placement and for an edit (#227 review): an edit
 * that rescaled the stored, already-rounded discount drifted a cent or more
 * from what checkout would charge for the same basket, and compounded on
 * every edit.
 */
export async function tradeDiscountFor(
  tx: Tx, customerId: string | null | undefined, caps: { tradeAccounts: boolean }, itemsSubtotal: number,
): Promise<number> {
  if (!customerId || !caps.tradeAccounts) return 0;
  const [customer] = await tx.select({
    tradeApproved: customers.tradeApproved,
    tradeDiscountPercent: customers.tradeDiscountPercent,
  }).from(customers).where(eq(customers.id, customerId)).limit(1);
  if (!customer?.tradeApproved || !customer.tradeDiscountPercent) return 0;
  return Math.round(itemsSubtotal * (Number(customer.tradeDiscountPercent) / 100) * 100) / 100;
}

/** The order-level discount: any manual amount plus the trade discount, never below 0 or above the subtotal. */
export function orderLevelDiscount(itemsSubtotal: number, manual: number, trade: number): number {
  return Math.min(Math.max(0, manual + trade), itemsSubtotal);
}
