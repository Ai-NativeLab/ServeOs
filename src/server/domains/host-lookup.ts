import { eq, or } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "@/server/tenancy/schema";

export type CustomHostMatch = {
  slug: string;
  /** The store's primary custom host. */
  primary: string;
  /** True when the request host is the www/apex companion, which 308s to `primary`. */
  isAlias: boolean;
};

/**
 * Which store, if any, a custom host belongs to — for the proxy (spec D5).
 *
 * Reads ONLY the routing projection on `tenants` (a control table, no RLS),
 * which the domains service fills only for hosts that have been live, so an
 * unverified, pending, disabled or removed host is simply not found. One
 * narrow indexed read (both columns are unique), remembered per process for a
 * minute — hits and misses alike, so a crawler cycling hostnames is not a
 * query per request — and bounded.
 */
const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;
const cache = new Map<string, { value: CustomHostMatch | null; expiresAt: number }>();

export function normalizeRequestHost(host: string): string {
  return host.split(":")[0].toLowerCase().replace(/\.$/, "");
}

export async function lookupCustomDomainHost(host: string, now: number = Date.now()): Promise<CustomHostMatch | null> {
  const h = normalizeRequestHost(host);
  const hit = cache.get(h);
  if (hit && hit.expiresAt > now) return hit.value;

  const [row] = await db
    .select({ slug: tenants.slug, customDomain: tenants.customDomain, customDomainAlias: tenants.customDomainAlias })
    .from(tenants)
    .where(or(eq(tenants.customDomain, h), eq(tenants.customDomainAlias, h)))
    .limit(1);
  const value = row?.customDomain
    ? { slug: row.slug, primary: row.customDomain, isAlias: row.customDomain !== h }
    : null;

  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(h, { value, expiresAt: now + TTL_MS });
  return value;
}

/** Test seam, and what a removal on THIS instance calls so it takes effect at once. */
export function clearCustomDomainHostCache(): void {
  cache.clear();
}
