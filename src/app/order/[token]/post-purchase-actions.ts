"use server";
import { headers } from "next/headers";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { acceptPostPurchaseOffer, OfferUnavailableError } from "@/server/conversion";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { DomainError } from "@/shared/errors";

export type PostPurchaseResult = { ok: true; orderNumber: number; statusToken: string } | { ok: false };

/**
 * The confirmation page's "Add it" (conversion spec §4): places a NEW order
 * linked to the one behind `token`. The store is the storefront host's; every
 * condition (pending, 15 minutes, once) is re-checked by the service.
 */
export async function acceptPostPurchaseAction(token: string): Promise<PostPurchaseResult> {
  const h = await headers();
  const slug = h.get("x-tenant-slug");
  if (!slug || typeof token !== "string") return { ok: false };
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return { ok: false };
  try {
    const placed = await acceptPostPurchaseOffer(tenant.id, token, { fingerprint: headersFingerprint(h) });
    return { ok: true, orderNumber: placed.orderNumber, statusToken: placed.statusToken };
  } catch (e) {
    if (e instanceof OfferUnavailableError || e instanceof DomainError) return { ok: false };
    throw e;
  }
}
