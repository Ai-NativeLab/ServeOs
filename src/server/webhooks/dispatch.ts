import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEndpoints, webhookEvents } from "./schema";
import { decryptSecret, signWebhook } from "./crypto";
import { payloadForEndpoint, personalFieldsSent } from "./outbox";
import { DELIVERY_TIMEOUT_MS, type WebhookTransport, type WebhookResponse } from "./transport";

export const MAX_ATTEMPTS = 8;
export const DISABLE_AFTER_CONSECUTIVE_FAILURES = 15;
const STALL_RECLAIM_SECONDS = 5 * 60;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;
/** A delivery slower than this counts as slow (the receiver should answer well inside the 10 s timeout). */
export const SLOW_DELIVERY_MS = 5_000;
/** Throttled when more than half of the endpoint's last SLOW_WINDOW attempts were slow. */
export const SLOW_WINDOW = 20;
/** A throttled endpoint gets at most one delivery per interval (in practice one per drain run). */
export const THROTTLE_INTERVAL_MS = 60_000;

/** Delay after attempt number `attempts` (1-7): 1, 2, 4, 8, 16, 32, 60 minutes. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_CAP_MS);
}

type Claimed = { id: string; endpointId: string; eventId: string; attempts: number; isTest: boolean };

/** The exact bytes sent, rebuilt identically on every attempt from the stored event and the endpoint's options. */
export function eventBody(
  e: { id: string; type: string; createdAt: Date; payload: unknown },
  includeCustomerContact = true,
): string {
  return JSON.stringify({
    id: `evt_${e.id.replace(/-/g, "")}`,
    type: e.type,
    created_at: e.createdAt.toISOString(),
    api_version: "v1",
    data: payloadForEndpoint(e.type, (e.payload ?? {}) as Record<string, unknown>, includeCustomerContact),
  });
}

/** Results where the request never left ServeOS: nothing was disclosed. */
const NOT_SENT = new Set(["endpoint_missing", "secret_unavailable", "payload_purged", "blocked_address", "https_required", "invalid_url", "port_not_allowed"]);

/** One delivery that sent customer personal data to a third party. */
export type Disclosure = { endpointId: string; host: string; eventId: string; eventType: string; orderId: string | null; fields: string[] };

/**
 * One attempt for one claimed delivery: sign, send, log, then either settle
 * (2xx), schedule a retry, or go dead. Counts toward the endpoint's
 * consecutive failures (test sends excepted) and disables it at the threshold.
 *
 * A send that carried personal data is pushed to `disclosures` (the drain
 * records one audit event per batch); with no sink it is recorded on its own
 * (a manual retry is a batch of one).
 */
export async function attemptDelivery(
  tenantId: string, d: Claimed, transport: WebhookTransport, disclosures?: Disclosure[],
): Promise<WebhookResponse> {
  const loaded = await withTenant(tenantId, async (tx) => {
    const [endpoint] = await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, d.endpointId)).limit(1);
    const [event] = await tx.select().from(webhookEvents).where(eq(webhookEvents.id, d.eventId)).limit(1);
    return { endpoint, event };
  });
  const { endpoint, event } = loaded;
  let result: WebhookResponse;
  if (!endpoint || !event) {
    result = { statusCode: null, error: "endpoint_missing", durationMs: 0 };
  } else if (event.payloadPurgedAt) {
    result = { statusCode: null, error: "payload_purged", durationMs: 0 };
  } else {
    let secret: string | null = null;
    try { secret = decryptSecret(endpoint.secretCiphertext); } catch { secret = null; }
    if (!secret) {
      result = { statusCode: null, error: "secret_unavailable", durationMs: 0 };
    } else {
      const body = eventBody(event, endpoint.includeCustomerContact);
      const ts = Math.floor(Date.now() / 1000);
      result = await transport({
        url: endpoint.url,
        body,
        headers: {
          "content-type": "application/json",
          "user-agent": "ServeOS-Webhooks/1",
          "serveos-event-id": `evt_${event.id.replace(/-/g, "")}`,
          "serveos-event-type": event.type,
          "serveos-timestamp": String(ts),
          "serveos-signature": signWebhook(secret, ts, body),
        },
      });
      const fields = personalFieldsSent(event.type, endpoint.includeCustomerContact);
      if (fields.length > 0 && !(result.error && NOT_SENT.has(result.error))) {
        const order = (event.payload as { order?: { id?: string } }).order;
        const disclosure: Disclosure = {
          endpointId: endpoint.id, host: safeHost(endpoint.url), eventId: event.id, eventType: event.type,
          orderId: order?.id ?? null, fields,
        };
        if (disclosures) disclosures.push(disclosure);
        else await recordDisclosures(tenantId, [disclosure]);
      }
    }
  }
  await recordResult(tenantId, d, result);
  return result;
}

/**
 * The disclosure record: ONE audit event per delivery batch (a drain run's
 * sends for one tenant, or one manual retry) saying which receivers got which
 * orders' personal data and which fields — never the values.
 */
export async function recordDisclosures(tenantId: string, list: Disclosure[]): Promise<void> {
  if (list.length === 0) return;
  const byEndpoint = new Map<string, { endpointId: string; host: string; orderIds: Set<string>; eventTypes: Set<string>; fields: Set<string>; deliveries: number }>();
  for (const x of list) {
    const r = byEndpoint.get(x.endpointId)
      ?? { endpointId: x.endpointId, host: x.host, orderIds: new Set(), eventTypes: new Set(), fields: new Set(), deliveries: 0 };
    if (x.orderId) r.orderIds.add(x.orderId);
    r.eventTypes.add(x.eventType);
    x.fields.forEach((f) => r.fields.add(f));
    r.deliveries++;
    byEndpoint.set(x.endpointId, r);
  }
  const recipients = [...byEndpoint.values()].map((r) => ({
    endpointId: r.endpointId, host: r.host, deliveries: r.deliveries,
    orderIds: [...r.orderIds], eventTypes: [...r.eventTypes], fields: [...r.fields],
  }));
  const hosts = recipients.map((r) => r.host).join(", ");
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "webhook.personal_data_disclosed",
      entityType: "webhook_endpoint",
      entityId: recipients.length === 1 ? recipients[0].endpointId : "batch",
      summary: `Customer personal data sent by webhook to ${hosts} (${list.length} deliver${list.length === 1 ? "y" : "ies"})`,
      metadata: { deliveries: list.length, recipients },
      actorType: "system",
    },
    tx,
  ));
}

async function recordResult(tenantId: string, d: Claimed, r: WebhookResponse): Promise<void> {
  const ok = r.statusCode !== null && r.statusCode >= 200 && r.statusCode < 300;
  const attempts = d.attempts + 1;
  await withTenant(tenantId, async (tx) => {
    const now = new Date();
    // A purged event can never be sent again: dead at once, not retried.
    const dead = !ok && (d.isTest || attempts >= MAX_ATTEMPTS || r.error === "payload_purged");
    // Settle the delivery FIRST: if its endpoint was deleted while the request
    // was in flight, the cascade took the delivery too and there is nothing
    // to log against (an attempt row would fail its foreign key).
    const [settled] = await tx.update(webhookDeliveries).set(ok
      ? { status: "succeeded", attempts, lastStatusCode: r.statusCode, lastError: null, lastAttemptAt: now, succeededAt: now }
      : {
          status: dead ? "dead" : "failed",
          attempts,
          lastStatusCode: r.statusCode,
          lastError: r.error ?? (r.statusCode !== null ? `http_${r.statusCode}` : "failed"),
          lastAttemptAt: now,
          nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)),
        })
      .where(eq(webhookDeliveries.id, d.id))
      .returning({ id: webhookDeliveries.id });
    if (!settled) return;
    await tx.insert(webhookDeliveryAttempts).values({
      tenantId, deliveryId: d.id, attemptNumber: attempts, statusCode: r.statusCode, error: r.error, durationMs: r.durationMs,
    });
    if (d.isTest) return;
    if (ok) await tx.update(webhookEndpoints).set({ consecutiveFailures: 0 }).where(eq(webhookEndpoints.id, d.endpointId));
    else await countFailure(tx, tenantId, d.endpointId);
    await assessSpeed(tx, tenantId, d.endpointId);
  });
}

/**
 * Slow-but-successful receivers are never disabled by the failure counter, yet
 * each one can hold a drain turn for up to 10 s. When most of an endpoint's
 * last 20 deliveries took over 5 s it is throttled to one delivery per
 * interval (queued deliveries wait, nothing is dropped) and the owners are
 * warned once per slow spell; the throttle lifts by itself when the window
 * recovers.
 */
async function assessSpeed(tx: Tx, tenantId: string, endpointId: string): Promise<void> {
  const { rows } = await tx.execute<{ slow: number }>(sql`
    SELECT count(*) FILTER (WHERE w.duration_ms > ${SLOW_DELIVERY_MS})::int AS slow FROM (
      SELECT a.duration_ms FROM webhook_delivery_attempts a
      JOIN webhook_deliveries d ON d.id = a.delivery_id
      WHERE d.endpoint_id = ${endpointId} AND NOT d.is_test
      ORDER BY a.created_at DESC, a.attempt_number DESC
      LIMIT ${SLOW_WINDOW}
    ) w
  `);
  const isSlow = (rows[0]?.slow ?? 0) * 2 > SLOW_WINDOW;
  const [ep] = await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, endpointId)).limit(1);
  if (!ep) return;
  if (!isSlow) {
    if (ep.slowSince || ep.throttledUntil) {
      await tx.update(webhookEndpoints).set({ slowSince: null, throttledUntil: null }).where(eq(webhookEndpoints.id, endpointId));
    }
    return;
  }
  const now = new Date();
  await tx.update(webhookEndpoints)
    .set({ slowSince: ep.slowSince ?? now, throttledUntil: new Date(now.getTime() + THROTTLE_INTERVAL_MS) })
    .where(eq(webhookEndpoints.id, endpointId));
  if (ep.slowSince) return; // already warned for this spell
  const host = safeHost(ep.url);
  await recordAuditEvent(
    { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    { action: "webhook.endpoint.throttled", entityType: "webhook_endpoint", entityId: ep.id,
      summary: `Webhook endpoint ${host} throttled: most recent deliveries took over ${SLOW_DELIVERY_MS / 1000} s`,
      metadata: { host, slowOfLast: SLOW_WINDOW, thresholdMs: SLOW_DELIVERY_MS }, actorType: "system" },
    tx,
  );
  await notify({ tenantId }, {
    type: "system_alert", severity: "warning",
    title: "A webhook endpoint is responding slowly",
    body: `Most recent deliveries to ${host} took more than ${SLOW_DELIVERY_MS / 1000} seconds, so ServeOS now sends to it at most once a minute and its events are queuing. Make the receiver answer quickly (acknowledge first, process later); full speed resumes automatically once it does.`,
    entityType: "webhook_endpoint", entityId: ep.id,
    targets: [{ role: "owner" }], channels: ["in_app"],
  }, tx);
}

async function countFailure(tx: Tx, tenantId: string, endpointId: string): Promise<void> {
  const [ep] = await tx.update(webhookEndpoints)
    .set({ consecutiveFailures: sql`${webhookEndpoints.consecutiveFailures} + 1` })
    .where(eq(webhookEndpoints.id, endpointId))
    .returning();
  if (!ep || ep.status !== "active" || ep.consecutiveFailures < DISABLE_AFTER_CONSECUTIVE_FAILURES) return;
  const reason = `Disabled automatically after ${ep.consecutiveFailures} consecutive failed deliveries`;
  await tx.update(webhookEndpoints)
    .set({ status: "disabled", disabledReason: reason, updatedAt: new Date() })
    .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.status, "active")));
  const host = safeHost(ep.url);
  await recordAuditEvent(
    { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    { action: "webhook.endpoint.auto_disabled", entityType: "webhook_endpoint", entityId: ep.id,
      summary: `Webhook endpoint ${host} disabled after ${ep.consecutiveFailures} consecutive failures`,
      metadata: { host, consecutiveFailures: ep.consecutiveFailures }, actorType: "system" },
    tx,
  );
  await notify({ tenantId }, {
    type: "system_alert", severity: "critical",
    title: "A webhook endpoint was disabled",
    body: `Deliveries to ${host} failed ${ep.consecutiveFailures} times in a row, so the endpoint was disabled. Fix the receiver, then re-enable it under Settings → Webhooks; queued deliveries resume.`,
    entityType: "webhook_endpoint", entityId: ep.id,
    targets: [{ role: "owner" }], channels: ["in_app"],
  }, tx);
}

export function safeHost(url: string): string {
  try { return new URL(url).host; } catch { return "(invalid url)"; }
}

export type DrainOptions = {
  /** Only this tenant (the post-response kick). */
  tenantId?: string;
  /** Most deliveries one tenant may send in one run. */
  limitPerTenant?: number;
  /** Wall time one tenant may spend in one run; once used, it waits for the next run. */
  perTenantBudgetMs?: number;
  /** Wall time for the whole run. No send starts unless a full timeout still fits before it. */
  deadlineMs?: number;
  /** Injected for tests; defaults to Date.now. */
  clock?: () => number;
};

export const DEFAULT_DRAIN = { limitPerTenant: 25, perTenantBudgetMs: 30_000, deadlineMs: 240_000 } as const;

async function claimOne(tenantId: string): Promise<Claimed | null> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<Claimed>(sql`
      UPDATE webhook_deliveries SET status = 'sending',
             next_attempt_at = now() + make_interval(secs => ${STALL_RECLAIM_SECONDS})
      WHERE id IN (
        SELECT d.id FROM webhook_deliveries d
        JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE d.status IN ('pending', 'failed', 'sending')
          AND d.next_attempt_at <= now()
          AND d.attempts < ${MAX_ATTEMPTS}
          AND e.status = 'active'
          AND (e.throttled_until IS NULL OR e.throttled_until <= now())
        ORDER BY d.next_attempt_at
        FOR UPDATE OF d SKIP LOCKED
        LIMIT 1
      )
      RETURNING id, endpoint_id AS "endpointId", event_id AS "eventId", attempts, is_test AS "isTest"
    `);
    return rows[0] ?? null;
  });
}

/**
 * The drain. Tenants take turns (round-robin, one delivery per turn, in a
 * shuffled order) so no tenant's queue or slow receiver can hold the others
 * back: each tenant has a time budget per run, the run has a deadline that is
 * checked before every send, and a tenant whose turn throws is dropped from
 * this run without touching anyone else's. Claims are one row at a time with
 * SKIP LOCKED (a row stuck in `sending` past the stall window is reclaimed),
 * so stopping early never strands claimed rows. Safe to run concurrently.
 */
export async function drainWebhookDeliveries(
  transport: WebhookTransport,
  opts: DrainOptions = {},
): Promise<{ succeeded: number; failed: number }> {
  const clock = opts.clock ?? Date.now;
  const limit = opts.limitPerTenant ?? DEFAULT_DRAIN.limitPerTenant;
  const budget = opts.perTenantBudgetMs ?? DEFAULT_DRAIN.perTenantBudgetMs;
  const startedAt = clock();
  const deadline = startedAt + (opts.deadlineMs ?? DEFAULT_DRAIN.deadlineMs);
  const tenantIds = opts.tenantId
    ? [opts.tenantId]
    : shuffle((await db.select({ id: tenants.id }).from(tenants)).map((t) => t.id));

  type Turn = { tenantId: string; spentMs: number; sent: number; disclosures: Disclosure[] };
  const turns: Turn[] = tenantIds.map((tenantId) => ({ tenantId, spentMs: 0, sent: 0, disclosures: [] }));
  try {
    return await runTurns(turns);
  } finally {
    // One disclosure record per tenant per run (the batch), whatever ended it.
    for (const turn of turns) {
      if (turn.disclosures.length === 0) continue;
      try { await recordDisclosures(turn.tenantId, turn.disclosures); } catch (e) {
        console.error(`[webhooks] disclosure record failed for tenant ${turn.tenantId}: ${e instanceof Error ? e.name : "error"}`);
      }
    }
  }

  async function runTurns(all: Turn[]): Promise<{ succeeded: number; failed: number }> {
    let queue = [...all];
    let succeeded = 0;
    let failed = 0;
    while (queue.length > 0) {
      const next: Turn[] = [];
      for (const turn of queue) {
        if (clock() + DELIVERY_TIMEOUT_MS > deadline) return { succeeded, failed };
        const t0 = clock();
        try {
          const d = await claimOne(turn.tenantId);
          if (!d) continue; // nothing due: this tenant is done for the run
          const r = await attemptDelivery(turn.tenantId, d, transport, turn.disclosures);
          if (r.statusCode !== null && r.statusCode >= 200 && r.statusCode < 300) succeeded++;
          else failed++;
        } catch (e) {
          // Name only: a driver error can carry query parameters (payload values).
          console.error(`[webhooks] drain failed for tenant ${turn.tenantId}: ${e instanceof Error ? e.name : "error"}`);
          continue; // dropped for this run; the stall window reclaims its claimed row
        }
        turn.spentMs += clock() - t0;
        turn.sent++;
        if (turn.sent < limit && turn.spentMs < budget) next.push(turn);
      }
      queue = next;
    }
    return { succeeded, failed };
  }
}

function shuffle<T>(xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
  return xs;
}
