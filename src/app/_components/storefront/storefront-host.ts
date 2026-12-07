import { headers } from "next/headers";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { headersFingerprint } from "@/server/audit/fingerprint";
import type { RequestOrigin } from "@/server/customers/self-audit";

/** The servable tenant of THIS storefront host — never from a form field. */
export async function storefrontTenantFromHost() {
  const h = await headers();
  if (h.get("x-surface") !== "storefront") return null;
  const slug = h.get("x-tenant-slug");
  if (!slug) return null;
  const tenant = await getTenantBySlug(slug);
  return tenant && isTenantServable(tenant) ? tenant : null;
}

/** Where this storefront request came from — what limits count by and audits record. */
export async function storefrontOrigin(): Promise<RequestOrigin> {
  const { ip, userAgent } = headersFingerprint(await headers());
  return { ip, userAgent };
}
