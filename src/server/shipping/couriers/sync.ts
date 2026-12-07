import { and, asc, eq, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { redactedCause } from "@/lib/redacted-cause";
import { accountForEndpoint, getCourierAccount, providerForAccount, resolveWebhookEndpoint, type CourierDeps } from "./accounts";
import { CourierError, CourierProtocolError } from "./errors";
import { applyCourierEvent, type EventOutcome } from "./progress";
import { courierWebhookEndpoints, shipments } from "./schema";
import { isCourierCode, type CourierCode, type CourierProvider, type Milestone } from "./types";

/** Webhook bodies larger than this are refused unread. */
export const MAX_WEBHOOK_BYTES = 256 * 1024;

export type WebhookResponse = { status: number; contentType: string; body: string; outcomes?: EventOutcome[] };

const reply = (status: number, error: string): WebhookResponse => ({ status, contentType: "application/json", body: JSON.stringify({ error }) });

/**
 * One courier webhook (D6). The tenant comes from the endpoint key in the URL
 * — the routing row written when the merchant connected the courier — never
 * from the body. Then the courier's documented authentication is checked with
 * that account's own secret; a failure stores nothing. Each event is applied
 * through the same idempotent, order-safe path as polling. After verification
 * the answer is the courier's documented acknowledgement even for a tracking
 * number we do not know, so a courier does not retry it forever.
 */
export async function ingestCourierWebhook(courierParam: string, endpointKey: string, headers: Headers, rawBody: string, deps: CourierDeps = {}): Promise<WebhookResponse> {
  if (!isCourierCode(courierParam)) return reply(404, "unknown courier");
  const courier: CourierCode = courierParam;
  if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BYTES) return reply(413, "too large");
  const route = await resolveWebhookEndpoint(courier, endpointKey);
  if (!route) return reply(404, "unknown endpoint");
  const account = await accountForEndpoint(route.tenantId, endpointKey);
  if (!account) return reply(404, "unknown endpoint");

  let provider: CourierProvider;
  try {
    provider = providerForAccount(account, deps);
  } catch (e) {
    console.error(`[couriers] webhook: cannot open the ${courier} account for tenant ${route.tenantId}`, redactedCause(e));
    return reply(503, "courier account unavailable");
  }
  const req = { headers, rawBody };
  if (!provider.verifyWebhook(req)) return reply(401, "unauthorized");

  let events;
  try {
    events = provider.parseWebhook(req);
  } catch (e) {
    if (e instanceof CourierProtocolError) return reply(400, "unreadable body");
    throw e;
  }
  const outcomes: EventOutcome[] = [];
  for (const event of events) outcomes.push((await applyCourierEvent(route.tenantId, courier, event, "webhook")).outcome);
  const ack = provider.webhookAck();
  return { status: 200, contentType: ack.contentType, body: ack.body, outcomes };
}

export type PollOptions = {
  /** Shipments whose newest courier event is older than this are polled. Default 2 h. */
  staleAfterMs?: number;
  /** Per run, across tenants. */
  limit?: number;
  now?: Date;
};

export type PollResult = { polled: number; applied: number; failed: number };

const TERMINAL_MILESTONES: Milestone[] = ["delivered", "returned", "cancelled"];

/**
 * The polling fallback (D6): for couriers or shipments whose webhooks do not
 * arrive, ask the courier. Oldest-first, capped per run; one shipment's
 * failure never stops the rest. Tenants are found through the webhook routing
 * table (every connected account has a row), then each tenant's shipments are
 * read under its own RLS.
 */
export async function pollStaleShipments(opts: PollOptions = {}, deps: CourierDeps = {}): Promise<PollResult> {
  const now = opts.now ?? new Date();
  const staleBefore = new Date(now.getTime() - (opts.staleAfterMs ?? 2 * 60 * 60 * 1000));
  let budget = opts.limit ?? 100;
  const result: PollResult = { polled: 0, applied: 0, failed: 0 };
  const tenants = await db.selectDistinct({ tenantId: courierWebhookEndpoints.tenantId }).from(courierWebhookEndpoints);

  for (const { tenantId } of tenants) {
    if (budget <= 0) break;
    const due = await withTenant(tenantId, (tx) => tx.select().from(shipments).where(and(
      eq(shipments.state, "active"),
      or(isNull(shipments.milestone), notInArray(shipments.milestone, TERMINAL_MILESTONES)),
      or(isNull(shipments.courierStatusAt), lt(shipments.courierStatusAt, staleBefore)),
      or(isNull(shipments.lastPolledAt), lt(shipments.lastPolledAt, staleBefore)),
    )).orderBy(sql`${shipments.lastPolledAt} asc nulls first`, asc(shipments.createdAt)).limit(budget));

    for (const shipment of due) {
      budget--;
      result.polled++;
      try {
        const account = await getCourierAccount(tenantId, shipment.courier);
        const status = await providerForAccount(account, deps).track({ courierShipmentId: shipment.courierShipmentId, trackingNumber: shipment.trackingNumber });
        const applied = await applyCourierEvent(tenantId, shipment.courier, {
          ...status, trackingNumber: shipment.trackingNumber,
          // One stored row per distinct polled status, not one per poll.
          dedupeKey: `${shipment.trackingNumber}:poll:${status.code}`,
        }, "poll");
        if (applied.outcome === "applied") result.applied++;
      } catch (e) {
        result.failed++;
        const why = e instanceof CourierError ? e.message : redactedCause(e);
        console.error(`[couriers] poll: ${shipment.courier} ${shipment.trackingNumber} (tenant ${tenantId}) failed`, why);
      } finally {
        await markPolled(tenantId, shipment.id, now);
      }
    }
  }
  return result;
}

async function markPolled(tenantId: string, shipmentId: string, at: Date): Promise<void> {
  await withTenant(tenantId, (tx) => tx.update(shipments).set({ lastPolledAt: at }).where(eq(shipments.id, shipmentId)));
}
