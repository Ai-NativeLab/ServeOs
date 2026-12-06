import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { tenants } from "./schema";

/**
 * The store's default storefront locale, for the proxy.
 *
 * The proxy runs on every storefront request that carries no language cookie,
 * so this is one narrow indexed read (`tenants.slug` is unique) remembered per
 * process for a minute — a merchant changing the default sees it within that
 * minute, and a first-time shopper costs at most one extra query per store per
 * minute rather than one per request. `tenants` is a control table (no RLS).
 */
const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;
const cache = new Map<string, { value: string | null; expiresAt: number }>();

export async function getTenantDefaultLocale(slug: string, now: number = Date.now()): Promise<string | null> {
  const hit = cache.get(slug);
  if (hit && hit.expiresAt > now) return hit.value;

  const [row] = await db
    .select({ defaultLocale: tenants.defaultLocale })
    .from(tenants)
    .where(eq(tenants.slug, slug))
    .limit(1);
  const value = row?.defaultLocale ?? null;

  // Unknown slugs are remembered too (a crawler probing subdomains must not
  // become a query per request), so the map is bounded.
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(slug, { value, expiresAt: now + TTL_MS });
  return value;
}

/** Test seam: the cache outlives the per-test table truncation. */
export function clearDefaultLocaleCache(): void {
  cache.clear();
}
