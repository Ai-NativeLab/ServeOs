import { asc, eq, inArray, sql } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { deriveSource, normalizeSourceFilter, sanitizeAttribution, type Attribution } from "@/lib/tracking/attribution";
import { parseVisitorId } from "@/lib/tracking/visitor";
import { orderAttribution } from "./schema";

/**
 * What the server learned about the shopper's browser at placement, kept only
 * with advertising consent (D13) for a later server-side purchase event.
 */
export type RelayContext = {
  clientIp: string | null;
  userAgent: string | null;
  fbp: string | null;
  ttp: string | null;
  eventSourceUrl: string | null;
};

export type OrderAttributionInput = {
  /** Already-sanitised by the route, sanitised again here (defence in depth). */
  data: Attribution | null;
  adConsent: boolean;
  relay?: RelayContext | null;
  /** The first-party visitor id cookie; kept regardless of consent (D16). */
  visitorId?: string | null;
  /** G14: the funnel session cookie (`serveos_fsid`); used only for the funnel's `order_placed`. */
  funnelSessionId?: string | null;
  /** G14: the shopper explicitly declined (`serveos_consent=denied`): no funnel event for this order. */
  funnelDeclined?: boolean;
};

const bound = (v: string | null | undefined, max: number) => (typeof v === "string" && v !== "" ? v.slice(0, max) : null);

/**
 * Writes the order's attribution row ON placeOrder's transaction. No audit
 * event of its own: it is a fact about the order, and `order.placed` is
 * emitted on the same transaction (allowlisted in audit/coverage.ts).
 */
export async function recordOrderAttribution(tx: Tx, tenantId: string, orderId: string, input: OrderAttributionInput): Promise<void> {
  const a = sanitizeAttribution(input.data);
  const relay = input.adConsent ? input.relay ?? null : null;
  await tx.insert(orderAttribution).values({
    tenantId,
    orderId,
    source: deriveSource(a),
    utmSource: a?.utmSource ?? null,
    utmMedium: a?.utmMedium ?? null,
    utmCampaign: a?.utmCampaign ?? null,
    utmTerm: a?.utmTerm ?? null,
    utmContent: a?.utmContent ?? null,
    fbclid: a?.fbclid ?? null,
    ttclid: a?.ttclid ?? null,
    gclid: a?.gclid ?? null,
    referrer: a?.referrer ?? null,
    landingPath: a?.landingPath ?? null,
    firstSeenAt: a?.firstSeenAt ? new Date(a.firstSeenAt) : null,
    adConsent: input.adConsent,
    visitorId: parseVisitorId(input.visitorId),
    clientIp: bound(relay?.clientIp, 64),
    userAgent: bound(relay?.userAgent, 500),
    fbp: bound(relay?.fbp, 200),
    ttp: bound(relay?.ttp, 200),
    eventSourceUrl: bound(relay?.eventSourceUrl, 500),
  });
}

/** The dashboard's view: where the order came from. Never the relay context. */
export type OrderAttributionView = Pick<
  Attribution,
  "utmSource" | "utmMedium" | "utmCampaign" | "utmTerm" | "utmContent" | "fbclid" | "ttclid" | "gclid" | "referrer" | "landingPath"
> & { source: string; firstSeenAt: Date | null; adConsent: boolean; visitorId: string | null };

export async function getOrderAttribution(tenantId: string, orderId: string): Promise<OrderAttributionView | null> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(orderAttribution).where(eq(orderAttribution.orderId, orderId)).limit(1));
  if (!row) return null;
  return {
    source: row.source, utmSource: row.utmSource, utmMedium: row.utmMedium, utmCampaign: row.utmCampaign,
    utmTerm: row.utmTerm, utmContent: row.utmContent, fbclid: row.fbclid, ttclid: row.ttclid, gclid: row.gclid,
    referrer: row.referrer, landingPath: row.landingPath, firstSeenAt: row.firstSeenAt, adConsent: row.adConsent,
    visitorId: row.visitorId,
  };
}

/** Parses the request facts the relay needs. Pure: the route passes headers. */
export function relayContextFromRequest(input: {
  forwardedFor: string | null;
  realIp: string | null;
  userAgent: string | null;
  fbp: string | null | undefined;
  ttp: string | null | undefined;
  referer: string | null;
  host: string | null;
}): RelayContext {
  const ip = (input.forwardedFor?.split(",")[0] ?? input.realIp ?? "").trim();
  const validIp = /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : null;
  let sourceUrl: string | null = null;
  try {
    // The page the purchase happened on: the shopper's own checkout page. A
    // Referer from another host is not this store's page and is not used.
    if (input.referer && input.host && new URL(input.referer).host === input.host) sourceUrl = input.referer;
  } catch {
    sourceUrl = null;
  }
  if (!sourceUrl && input.host) sourceUrl = `https://${input.host}/checkout`;
  const cookieShaped = (v: string | null | undefined) => (typeof v === "string" && /^[\w.-]{1,200}$/.test(v) ? v : null);
  return {
    clientIp: validIp,
    userAgent: input.userAgent ? input.userAgent.slice(0, 500) : null,
    fbp: cookieShaped(input.fbp),
    ttp: cookieShaped(input.ttp),
    eventSourceUrl: sourceUrl ? sourceUrl.split("#")[0].slice(0, 500) : null,
  };
}

/** A source as the orders filter accepts it (every value `deriveSource` can
 *  produce); anything else is "no filter". The value only ever reaches SQL as
 *  a bound parameter. */
export function parseSourceFilter(raw: string | null | undefined): string | null {
  return normalizeSourceFilter(raw);
}

/** The source of each listed order that has one (web orders). */
export async function getOrderSources(tenantId: string, orderIds: string[]): Promise<Map<string, string>> {
  if (orderIds.length === 0) return new Map();
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ orderId: orderAttribution.orderId, source: orderAttribution.source })
      .from(orderAttribution).where(inArray(orderAttribution.orderId, orderIds)));
  return new Map(rows.map((r) => [r.orderId, r.source]));
}

/** Every source this store has seen, most orders first — the filter's options. */
export async function listOrderSources(tenantId: string): Promise<{ source: string; orders: number }[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ source: orderAttribution.source, orders: sql<number>`count(*)::int` })
      .from(orderAttribution).groupBy(orderAttribution.source)
      .orderBy(sql`count(*) desc`, asc(orderAttribution.source)).limit(50));
  return rows;
}
