import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { notify } from "@/server/notifications/service";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEndpoints, webhookEvents } from "./schema";
import { decryptSecret, signWebhook } from "./crypto";
import type { WebhookTransport, WebhookResponse } from "./transport";

export const MAX_ATTEMPTS = 8;
export const DISABLE_AFTER_CONSECUTIVE_FAILURES = 15;
const STALL_RECLAIM_SECONDS = 5 * 60;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60_000;

/** Delay after attempt number `attempts` (1-7): 1, 2, 4, 8, 16, 32, 60 minutes. */
export function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_CAP_MS);
}

type Claimed = { id: string; endpointId: string; eventId: string; attempts: number; isTest: boolean };

/** The exact bytes sent, rebuilt identically on every attempt from the stored event. */
export function eventBody(e: { id: string; type: string; createdAt: Date; payload: unknown }): string {
  return JSON.stringify({
    id: `evt_${e.id.replace(/-/g, "")}`,
    type: e.type,
    created_at: e.createdAt.toISOString(),
    api_version: "v1",
    data: e.payload,
  });
}

/**
 * One attempt for one claimed delivery: sign, send, log, then either settle
 * (2xx), schedule a retry, or go dead. Counts toward the endpoint's
 * consecutive failures (test sends excepted) and disables it at the threshold.
 */
export async function attemptDelivery(tenantId: string, d: Claimed, transport: WebhookTransport): Promise<WebhookResponse> {
  const loaded = await withTenant(tenantId, async (tx) => {
    const [endpoint] = await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, d.endpointId)).limit(1);
    const [event] = await tx.select().from(webhookEvents).where(eq(webhookEvents.id, d.eventId)).limit(1);
    return { endpoint, event };
  });
  const { endpoint, event } = loaded;
  let result: WebhookResponse;
  if (!endpoint || !event) {
    result = { statusCode: null, error: "endpoint_missing", durationMs: 0 };
  } else {
    let secret: string | null = null;
    try { secret = decryptSecret(endpoint.secretCiphertext); } catch { secret = null; }
    if (!secret) {
      result = { statusCode: null, error: "secret_unavailable", durationMs: 0 };
    } else {
      const body = eventBody(event);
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
    }
  }
  await recordResult(tenantId, d, result);
  return result;
}

async function recordResult(tenantId: string, d: Claimed, r: WebhookResponse): Promise<void> {
  const ok = r.statusCode !== null && r.statusCode >= 200 && r.statusCode < 300;
  const attempts = d.attempts + 1;
  await withTenant(tenantId, async (tx) => {
    await tx.insert(webhookDeliveryAttempts).values({
      tenantId, deliveryId: d.id, attemptNumber: attempts, statusCode: r.statusCode, error: r.error, durationMs: r.durationMs,
    });
    const now = new Date();
    if (ok) {
      await tx.update(webhookDeliveries).set({
        status: "succeeded", attempts, lastStatusCode: r.statusCode, lastError: null, lastAttemptAt: now, succeededAt: now,
      }).where(eq(webhookDeliveries.id, d.id));
      if (!d.isTest) await tx.update(webhookEndpoints).set({ consecutiveFailures: 0 }).where(eq(webhookEndpoints.id, d.endpointId));
      return;
    }
    const dead = d.isTest || attempts >= MAX_ATTEMPTS;
    await tx.update(webhookDeliveries).set({
      status: dead ? "dead" : "failed",
      attempts,
      lastStatusCode: r.statusCode,
      lastError: r.error ?? (r.statusCode !== null ? `http_${r.statusCode}` : "failed"),
      lastAttemptAt: now,
      nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)),
    }).where(eq(webhookDeliveries.id, d.id));
    if (!d.isTest) await countFailure(tx, tenantId, d.endpointId);
  });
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

/**
 * The drain: per tenant (the tables are FORCE RLS), claim due deliveries of
 * ACTIVE endpoints with SKIP LOCKED — a row stuck in `sending` past the stall
 * window is reclaimed — then attempt each. Safe to run concurrently.
 */
export async function drainWebhookDeliveries(
  transport: WebhookTransport,
  opts: { tenantId?: string; limitPerTenant?: number } = {},
): Promise<{ succeeded: number; failed: number }> {
  const limit = opts.limitPerTenant ?? 25;
  const tenantIds = opts.tenantId
    ? [opts.tenantId]
    : (await db.select({ id: tenants.id }).from(tenants)).map((t) => t.id);
  let succeeded = 0;
  let failed = 0;
  for (const tenantId of tenantIds) {
    const claimed = await withTenant(tenantId, async (tx) => {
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
          ORDER BY d.next_attempt_at
          FOR UPDATE OF d SKIP LOCKED
          LIMIT ${limit}
        )
        RETURNING id, endpoint_id AS "endpointId", event_id AS "eventId", attempts, is_test AS "isTest"
      `);
      return rows;
    });
    for (const d of claimed) {
      const r = await attemptDelivery(tenantId, d, transport);
      if (r.statusCode !== null && r.statusCode >= 200 && r.statusCode < 300) succeeded++;
      else failed++;
    }
  }
  return { succeeded, failed };
}
