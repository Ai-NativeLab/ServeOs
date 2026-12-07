import { buildTenantUrl } from "@/lib/urls";
import type { GatewayProvider } from "./types";

/**
 * Absolute URLs the gateway is given. Both are built ONLY from server
 * configuration (`ROOT_DOMAIN`) and server-held values (a tenant's slug, an
 * order's status token) — nothing from the request chooses them, so neither
 * can be turned into an open redirect.
 */
export function platformUrl(path: string): string {
  const root = process.env.ROOT_DOMAIN ?? (process.env.NODE_ENV === "development" ? "serveos.localhost" : "serveos.tech");
  const isLocal = root.includes("localhost") || root.startsWith("127.0.0.1");
  const port = isLocal && !root.includes(":") ? `:${process.env.PORT ?? "3000"}` : "";
  return `${isLocal ? "http" : "https"}://${root}${port}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Where the merchant's gateway account must send its transaction callbacks. */
export function gatewayWebhookUrl(provider: GatewayProvider): string {
  return platformUrl(`/api/payments/webhook/${provider}`);
}

/** Where the shopper lands after paying: their own order page on the store's own host. */
export function orderReturnUrl(tenantSlug: string, statusToken: string): string {
  return buildTenantUrl(tenantSlug, `/order/${encodeURIComponent(statusToken)}`);
}
