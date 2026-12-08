import { buildTenantUrl } from "@/lib/urls";
import type { Tenant } from "@/server/tenancy/schema";

export type PrimaryUrlTenant = Pick<Tenant, "slug" | "customDomain" | "customDomainLive">;

/**
 * THE store's absolute URL (spec D9) — the one helper every absolute store
 * link should come from: canonical tags, emails, WhatsApp links, QR codes,
 * and (on other branches) feeds, sitemaps and webhooks.
 *
 * The custom domain when it is live (verified and DNS healthy), always over
 * HTTPS; otherwise the `{slug}.<root>` address exactly as `buildTenantUrl`
 * builds it. Pure: it takes the tenant row the caller already holds.
 */
export function storePrimaryUrl(tenant: PrimaryUrlTenant, pathAndQuery?: string): string {
  if (tenant.customDomain && tenant.customDomainLive) {
    if (!pathAndQuery) return `https://${tenant.customDomain}`;
    const path = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
    return `https://${tenant.customDomain}${path}`;
  }
  return buildTenantUrl(tenant.slug, pathAndQuery);
}

/** The host part of `storePrimaryUrl`. */
export function storePrimaryHost(tenant: PrimaryUrlTenant): string {
  return new URL(storePrimaryUrl(tenant)).host;
}
