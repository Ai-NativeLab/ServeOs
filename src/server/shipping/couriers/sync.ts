import { and, asc, eq, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { redactedCause } from "@/lib/redacted-cause";
import { accountForEndpoint, getCourierAccount, providerForAccount, resolveWebhookEndpoint, type CourierDeps } from "./accounts";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { CourierError, CourierProtocolError, CourierTrackingNotReadyError } from "./errors";
import { COURIER_NAMES } from "./registry";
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

/**
 * One worker pass's budget (review item 5). The route declares
 * `maxDuration = 300`; work is STARTED only within this budget, so the call in
 * flight — at most two courier calls at the transport's 15 s timeout (a
 * reconcile's search + cancel) — still finishes inside the platform's limit.
 * What is not reached waits for the next tick (every 30 minutes).
 */
export const COURIER_PASS_BUDGET_MS = 240_000;

/** A pending booking is reconciled only once older than this — far beyond any send's own duration. */
export const PENDING_GRACE_MS = 15 * 60 * 1000;

export type PollOptions = {
  /** Shipments whose newest courier event is older than this are polled. Default 2 h. */
  staleAfterMs?: number;
  /**
   * Shipments younger than this are not polled (review item 8): the courier
   * has nothing to say yet (J&T answers a fresh waybill with no scans). Default 30 min.
   */
  minAgeMs?: number;
  /** Per run, across tenants. */
  limit?: number;
  now?: Date;
  /** Stop starting courier calls after this long (default COURIER_PASS_BUDGET_MS). */
  budgetMs?: number;
  /** Elapsed-time clock for the budget, separate from `now` (which tests freeze). */
  clockMs?: () => number;
};

export type PollResult = {
  polled: number;
  applied: number;
  failed: number;
  /** The courier has no tracking yet — not a failure. */
  notReady: number;
  /** Due, but the pass ran out of time: polled next tick. */
  deferred: number;
};

/**
 * Terminal for polling: the courier's own end states. `cancelled` is NOT one
 * (review item 1): a courier cancellation after pickup leaves the order
 * `returning` with the shipment active, and it must keep syncing until the
 * parcel is back. A cancellation before pickup closes the shipment instead
 * (`state = cancelled`), which ends polling.
 */
const TERMINAL_MILESTONES: Milestone[] = ["delivered", "returned"];

/**
 * The polling fallback (D6): for couriers or shipments whose webhooks do not
 * arrive, ask the courier. Oldest-first, capped per run; one shipment's
 * failure never stops the rest. Tenants are found through the webhook routing
 * table (every connected account has a row), then each tenant's shipments are
 * read under its own RLS.
 */
export async function pollStaleShipments(opts: PollOptions = {}, deps: CourierDeps = {}): Promise<PollResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clockMs ?? Date.now;
  const started = clock();
  const budgetMs = opts.budgetMs ?? COURIER_PASS_BUDGET_MS;
  const staleBefore = new Date(now.getTime() - (opts.staleAfterMs ?? 2 * 60 * 60 * 1000));
  const bornBefore = new Date(now.getTime() - (opts.minAgeMs ?? 30 * 60 * 1000));
  let budget = opts.limit ?? 100;
  const result: PollResult = { polled: 0, applied: 0, failed: 0, notReady: 0, deferred: 0 };
  const tenants = await db.selectDistinct({ tenantId: courierWebhookEndpoints.tenantId }).from(courierWebhookEndpoints);

  for (const { tenantId } of tenants) {
    if (budget <= 0) break;
    const due = await withTenant(tenantId, (tx) => tx.select().from(shipments).where(and(
      eq(shipments.state, "active"),
      lt(shipments.createdAt, bornBefore),
      or(isNull(shipments.milestone), notInArray(shipments.milestone, TERMINAL_MILESTONES)),
      or(isNull(shipments.courierStatusAt), lt(shipments.courierStatusAt, staleBefore)),
      or(isNull(shipments.lastPolledAt), lt(shipments.lastPolledAt, staleBefore)),
    )).orderBy(sql`${shipments.lastPolledAt} asc nulls first`, asc(shipments.createdAt)).limit(budget));

    for (const shipment of due) {
      // Deadline BEFORE each courier call: what is left is polled next tick
      // (its last_polled_at is untouched, so it stays first in line).
      if (clock() - started > budgetMs) {
        result.deferred++;
        continue;
      }
      budget--;
      result.polled++;
      try {
        const account = await getCourierAccount(tenantId, shipment.courier);
        const ref = { courierShipmentId: shipment.courierShipmentId!, trackingNumber: shipment.trackingNumber! };
        const status = await providerForAccount(account, deps).track(ref);
        // Review item 7: an unchanged status is skipped (stored once however
        // often it is polled), but a status that RETURNS after a different one
        // (A → B → A) is a new event: the dedupe key carries the courier's time.
        if (status.code === shipment.courierStatus) continue;
        const applied = await applyCourierEvent(tenantId, shipment.courier, {
          ...status, trackingNumber: ref.trackingNumber,
          dedupeKey: `${ref.trackingNumber}:poll:${status.code}:${status.occurredAt.getTime()}`,
        }, "poll");
        if (applied.outcome === "applied") result.applied++;
      } catch (e) {
        if (e instanceof CourierTrackingNotReadyError) {
          result.notReady++;
        } else {
          result.failed++;
          const why = e instanceof CourierError ? e.message : redactedCause(e);
          console.error(`[couriers] poll: ${shipment.courier} ${shipment.trackingNumber} (tenant ${tenantId}) failed`, why);
        }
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

export type ReconcileOptions = { now?: Date; graceMs?: number; budgetMs?: number; clockMs?: () => number; limit?: number };
export type ReconcileResult = { checked: number; cancelled: number; abandoned: number; failed: number; deferred: number };

/**
 * Resolves `pending` shipments (review item 5): bookings whose send died
 * between the courier's create call and our commit, or whose answer was lost.
 * Only rows older than PENDING_GRACE_MS, so an in-flight send is never touched.
 * For each: find the booking at the courier — by the tracking number if the
 * send recorded one, otherwise by the client reference the courier stores —
 * and CANCEL it (the order was never moved to `awaiting_pickup`, so a parcel
 * booked for it is an orphan); then release the row so the order can be sent
 * again. No booking found: the row is released. Any error: the row stays
 * pending and is retried next tick. Audited either way.
 */
export async function reconcilePendingShipments(opts: ReconcileOptions = {}, deps: CourierDeps = {}): Promise<ReconcileResult> {
  const now = opts.now ?? new Date();
  const clock = opts.clockMs ?? Date.now;
  const started = clock();
  const budgetMs = opts.budgetMs ?? COURIER_PASS_BUDGET_MS;
  const olderThan = new Date(now.getTime() - (opts.graceMs ?? PENDING_GRACE_MS));
  const result: ReconcileResult = { checked: 0, cancelled: 0, abandoned: 0, failed: 0, deferred: 0 };
  let budget = opts.limit ?? 50;
  const tenants = await db.selectDistinct({ tenantId: courierWebhookEndpoints.tenantId }).from(courierWebhookEndpoints);

  for (const { tenantId } of tenants) {
    if (budget <= 0) break;
    const rows = await withTenant(tenantId, (tx) => tx.select().from(shipments)
      .where(and(eq(shipments.state, "pending"), lt(shipments.createdAt, olderThan)))
      .orderBy(asc(shipments.createdAt)).limit(budget));
    for (const row of rows) {
      if (clock() - started > budgetMs) {
        result.deferred++;
        continue;
      }
      budget--;
      result.checked++;
      try {
        const account = await getCourierAccount(tenantId, row.courier);
        const provider = providerForAccount(account, deps);
        const ref = row.trackingNumber && row.courierShipmentId
          ? { courierShipmentId: row.courierShipmentId, trackingNumber: row.trackingNumber }
          : row.clientReference ? await provider.findByReference(row.clientReference) : null;
        if (ref) await provider.cancelShipment(ref);
        await withTenant(tenantId, async (tx) => {
          const [gone] = await tx.delete(shipments).where(and(eq(shipments.id, row.id), eq(shipments.state, "pending"))).returning({ id: shipments.id });
          if (!gone) return;
          await recordAuditEvent(
            { tenantId, branchId: null, actorUserId: null, fingerprint: emptyFingerprint() },
            {
              action: ref ? "shipment.orphan_cancelled" : "shipment.booking_released", entityType: "order", entityId: row.orderId,
              summary: ref
                ? `${COURIER_NAMES[row.courier]} booking ${ref.trackingNumber} was made but never recorded; cancelled at the courier`
                : `${COURIER_NAMES[row.courier]} booking attempt left unconfirmed; the courier has none — released`,
              metadata: { courier: row.courier, shipmentId: row.id, clientReference: row.clientReference, trackingNumber: ref?.trackingNumber ?? null, codAmount: row.codAmount },
              actorType: "system",
            },
            tx,
          );
        });
        if (ref) result.cancelled++;
        else result.abandoned++;
      } catch (e) {
        result.failed++;
        const why = e instanceof CourierError ? e.message : redactedCause(e);
        console.error(`[couriers] reconcile: pending ${row.courier} booking ${row.clientReference} (tenant ${tenantId}) unresolved`, why);
      }
    }
  }
  return result;
}
