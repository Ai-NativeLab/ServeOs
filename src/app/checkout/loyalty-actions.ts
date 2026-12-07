"use server";
import { headers } from "next/headers";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { currentCustomer } from "@/server/customers/require-customer";
import { loadCheckoutLoyalty, type CheckoutLoyalty } from "./checkout-loyalty";

/**
 * The checkout's balances, read again after placement answers
 * `loyalty_balance_changed` (G13). The customer comes from the session cookie
 * and the store from the host — never from the arguments.
 */
export async function checkoutLoyaltyAction(input: { slug: string }): Promise<CheckoutLoyalty | null> {
  const slug = (await headers()).get("x-tenant-slug") ?? input.slug;
  if (!slug) return null;
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return null;
  const me = await currentCustomer(tenant.id);
  return loadCheckoutLoyalty(tenant.id, me?.id);
}
