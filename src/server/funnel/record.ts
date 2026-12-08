import { and, eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { products } from "@/server/catalog/schema";
import { orderAttribution } from "@/server/tracking/schema";
import { normalizeCampaign, normalizeSource } from "@/lib/funnel/labels";
import { parseVisitorId } from "@/lib/tracking/visitor";
import { BEACON_EVENTS, type BeaconEventName } from "@/lib/funnel/beacon";
import { takeFunnelBudget, VISITOR_EVENTS_PER_MINUTE } from "./budget";
import { visitorHash } from "./keys";
import { funnelEvents } from "./schema";

/**
 * Recording funnel events (G14, spec A2–A7).
 *
 * The beacon path is ANONYMOUS and emits no audit event — an anonymous
 * visitor must not be able to grow a store's hash-chained trail at will
 * (allowlisted in `audit/coverage.ts`, as the payment-proof upload is). The
 * order events ride on the order's own transaction, beside `order.placed` /
 * `order.status_changed`.
 *
 * Nothing stored identifies a person: the visitor is a per-day salted hash
 * (`./keys`), labels are normalised with email- or phone-like values dropped
 * (`@/lib/funnel/labels`).
 */
export { VISITOR_EVENTS_PER_MINUTE };

export type BeaconInput = {
  event: BeaconEventName;
  productId: string | null;
  source: string | null;
  campaign: string | null;
  /** The page token the server-rendered page issued (verified by the route). */
  token: string | null;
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
  const visit = event === "visit";
  return {
    event,
    productId: visit ? null : productId,
    source: visit ? normalizeSource(typeof b.s === "string" ? b.s : null) : null,
    campaign: visit ? normalizeCampaign(typeof b.c === "string" ? b.c : null) : null,
    token: typeof b.k === "string" && b.k.length <= 80 ? b.k : null,
  };
}

export type BeaconOutcome = "recorded" | "duplicate_visit" | "rate_limited" | "unknown_product";

/**
 * Records one beacon event for a known visitor in a known session (or none:
 * only a visit starts a session, so another event without one is recorded
 * with no session). A second visit in a session is dropped by the database
 * (one visit per session, a unique index), atomically.
 */
export async function recordBeaconEvent(
  tenantId: string,
  ctx: { visitorId: string; sessionId: string | null; now?: Date },
  input: Pick<BeaconInput, "event" | "productId" | "source" | "campaign">,
): Promise<BeaconOutcome> {
  const now = ctx.now ?? new Date();
  const hash = await visitorHash(ctx.visitorId, now);
  if (!(await takeFunnelBudget(`v:${tenantId}:${hash}`, VISITOR_EVENTS_PER_MINUTE, now))) return "rate_limited";
  return withTenant(tenantId, async (tx) => {
    if (input.productId) {
      const [p] = await tx.select({ id: products.id }).from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.id, input.productId))).limit(1);
      if (!p) return "unknown_product";
    }
    const inserted = await tx.insert(funnelEvents).values({
      tenantId, occurredAt: now, event: input.event, visitorHash: hash, sessionId: ctx.sessionId,
      productId: input.productId, source: input.source, campaign: input.campaign,
    }).onConflictDoNothing().returning({ id: funnelEvents.id });
    return inserted.length > 0 ? "recorded" : "duplicate_visit";
  });
}

/**
 * `order_placed` / `order_completed` for a WEB order, on the order's own
 * transaction. `order_placed` is skipped when the shopper declined (the order
 * route passes `declined`); `order_completed` only follows an `order_placed`
 * that was recorded, so a declined shopper's order leaves no funnel trace.
 */
export async function recordOrderFunnelEvent(
  tx: Tx, tenantId: string, orderId: string, event: "order_placed" | "order_completed",
  ids: { visitorId?: string | null; sessionId?: string | null; declined?: boolean } = {},
): Promise<void> {
  if (ids.declined) return;
  const now = new Date();
  if (event === "order_completed") {
    const [placed] = await tx.select({ id: funnelEvents.id }).from(funnelEvents)
      .where(and(eq(funnelEvents.orderId, orderId), eq(funnelEvents.event, "order_placed"))).limit(1);
    if (!placed) return;
  }
  // Re-validated here: the caller's ids come from cookies, and a malformed one
  // must cost the order nothing (it is simply not linked).
  let visitorId = parseVisitorId(ids.visitorId);
  if (visitorId === null) {
    const [a] = await tx.select({ visitorId: orderAttribution.visitorId }).from(orderAttribution)
      .where(eq(orderAttribution.orderId, orderId)).limit(1);
    visitorId = a?.visitorId ?? null;
  }
  await tx.insert(funnelEvents).values({
    tenantId, event, orderId, occurredAt: now,
    visitorHash: visitorId ? await visitorHash(visitorId, now) : null,
    sessionId: event === "order_placed" ? parseVisitorId(ids.sessionId) : null,
  });
}
