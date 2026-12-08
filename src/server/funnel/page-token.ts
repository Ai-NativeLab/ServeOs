import { isTenantServable } from "@/server/tenancy/service";
import { parseVisitorId } from "@/lib/tracking/visitor";
import { issuePageToken } from "./keys";

/**
 * The funnel token a server-rendered storefront page carries (`<body
 * data-funnel-token>`, read by `@/lib/funnel/beacon`). Issued for the visitor
 * id the proxy declared (`x-serveos-vid`, the browser's own cookie or the one
 * issued with this page) and only when the proxy issued a funnel session
 * (`x-serveos-fsid`) — it does not for a browser that declined. Null when
 * there is nothing to issue, or the key store is unreachable (the page must
 * render either way; beacons are then simply not recorded).
 */
export async function storefrontFunnelToken(headers: { get(name: string): string | null }, tenant: { id: string; status: string }): Promise<string | null> {
  const visitorId = parseVisitorId(headers.get("x-serveos-vid"));
  if (!visitorId || !parseVisitorId(headers.get("x-serveos-fsid")) || !isTenantServable(tenant)) return null;
  try {
    return await issuePageToken(tenant.id, visitorId);
  } catch (error) {
    console.error("funnel page token not issued", { error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}
