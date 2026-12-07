import { and, count, eq, gte } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import { orderAttribution } from "@/server/tracking/schema";
import { normalizeSourceFilter } from "@/lib/tracking/attribution";
import { parseVisitorId } from "@/lib/tracking/visitor";
import { BEACON_EVENTS, type BeaconEventName } from "@/lib/funnel/beacon";
import { funnelEvents } from "./schema";

/**
 * Recording funnel events (G14, spec A2–A7).
 *
 * The beacon path is ANONYMOUS and emits no audit event — an anonymous
 * visitor must not be able to grow a store's hash-chained trail at will
 * (allowlisted in `audit/coverage.ts`, as the payment-proof upload is). The
 * order events ride on the order's own transaction, beside `order.placed` /
 * `order.status_changed`.
 */

/** Per visitor, per minute (spec A5). */
export const VISITOR_EVENTS_PER_MINUTE = 60;
const CAMPAIGN_MAX = 200;
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g;

export type BeaconInput = {
  event: BeaconEventName;
  productId: string | null;
  source: string | null;
  campaign: string | null;
};

/** The beacon body (already size-bounded by the route), or null when malformed. */
export function parseBeaconBody(raw: string): BeaconInput | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  const event = BEACON_EVENTS.find((e) => e === b.e);
  if (!event) return null;
  const productId = parseVisitorId(typeof b.p === "string" ? b.p : null);
  if (event !== "visit" && !productId) return null;
  const campaign = typeof b.c === "string" ? b.c.replace(CONTROL, "").trim().slice(0, CAMPAIGN_MAX).trim() || null : null;
  return {
    event,
    productId: event === "visit" ? null : productId,
    source: event === "visit" ? (normalizeSourceFilter(typeof b.s === "string" ? b.s : null) ?? "direct") : null,
    campaign: event === "visit" ? campaign : null,
  };
}

export type BeaconOutcome = "recorded" | "duplicate_visit" | "rate_limited" | "unknown_product";

/**
 * Records one beacon event for a known visitor. `newSession` says whether the
 * request arrived without a live session cookie: a visit is recorded only
 * then, so a visit is a session start (spec A4).
 */
export async function recordBeaconEvent(
  tenantId: string,
  ctx: { visitorId: string; sessionId: string; newSession: boolean; now?: Date },
  input: BeaconInput,
): Promise<BeaconOutcome> {
  const now = ctx.now ?? new Date();
  if (input.event === "visit" && !ctx.newSession) return "duplicate_visit";
  return withTenant(tenantId, async (tx) => {
    const [{ n }] = await tx.select({ n: count() }).from(funnelEvents).where(and(
      eq(funnelEvents.tenantId, tenantId), eq(funnelEvents.visitorId, ctx.visitorId),
      gte(funnelEvents.occurredAt, new Date(now.getTime() - 60_000)),
    ));
    if (Number(n) >= VISITOR_EVENTS_PER_MINUTE) return "rate_limited";
    if (input.productId) {
      const [p] = await tx.select({ id: products.id }).from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.id, input.productId))).limit(1);
      if (!p) return "unknown_product";
    }
    await tx.insert(funnelEvents).values({
      tenantId, occurredAt: now, event: input.event, visitorId: ctx.visitorId, sessionId: ctx.sessionId,
      productId: input.productId, source: input.source, campaign: input.campaign,
    });
    return "recorded";
  });
}

/**
 * `order_placed` / `order_completed` for a WEB order, on the order's own
 * transaction. The visitor id comes from the order's attribution row when the
 * caller does not have it (completion happens in the dashboard, days later).
 */
export async function recordOrderFunnelEvent(
  tx: Tx, tenantId: string, orderId: string, event: "order_placed" | "order_completed",
  ids: { visitorId?: string | null; sessionId?: string | null } = {},
): Promise<void> {
  // Re-validated here: the caller's ids come from cookies, and a malformed one
  // must cost the order nothing (it is simply not linked).
  let visitorId = parseVisitorId(ids.visitorId);
  if (visitorId === null) {
    const [a] = await tx.select({ visitorId: orderAttribution.visitorId }).from(orderAttribution)
      .where(eq(orderAttribution.orderId, orderId)).limit(1);
    visitorId = a?.visitorId ?? null;
  }
  await tx.insert(funnelEvents).values({ tenantId, event, orderId, visitorId, sessionId: parseVisitorId(ids.sessionId) });
}
