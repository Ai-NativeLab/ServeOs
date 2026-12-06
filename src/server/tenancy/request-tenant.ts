import { cache } from "react";
import { getTenantBySlug } from "./service";
import type { Tenant } from "./schema";

/**
 * The storefront's tenant, looked up once per request.
 *
 * The root layout's `generateMetadata`, the layout body and the page each need
 * the tenant; without this they each ran the same query. React's `cache()`
 * memoises per server render, so all three share one read. It is deliberately
 * a separate function from `getTenantBySlug`: services, route handlers and
 * scripts keep the uncached read and can never see a stale tenant.
 */
export const getRequestTenantBySlug: (slug: string) => Promise<Tenant | null> = cache(
  (slug: string) => getTenantBySlug(slug),
);
