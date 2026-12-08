import { and, count, desc, eq, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { DomainError, type Locale } from "@/shared/errors";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEndpoints, webhookEvents, type WebhookEndpoint } from "./schema";
import { encryptSecret, generateSigningSecret } from "./crypto";
import { assertSafeWebhookUrl, type Resolver } from "./url-guard";
import { WEBHOOK_EVENT_TYPES, TEST_EVENT_TYPE, eventCarriesPersonalData, type WebhookEventType } from "./outbox";
import { attemptDelivery, safeHost } from "./dispatch";
import type { WebhookResponse, WebhookTransport } from "./transport";

export const MAX_ENDPOINTS = 10;

export class WebhookInputError extends DomainError {
  readonly code = "invalid_webhook_input";
  constructor(public reason: string) { super(reason); this.name = "WebhookInputError"; }
  messageFor(locale: Locale): string { return locale === "ar" ? "بيانات غير صالحة" : this.reason; }
}
export class WebhookNotFoundError extends DomainError {
  readonly code = "webhook_not_found";
  constructor(what = "Webhook endpoint") { super(`${what} not found`); this.name = "WebhookNotFoundError"; }
  messageFor(locale: Locale): string { return locale === "ar" ? "غير موجود" : this.message; }
}

/** Never the ciphertext. */
export type WebhookEndpointView = Omit<WebhookEndpoint, "secretCiphertext" | "events"> & { events: WebhookEventType[] };

function toView(e: WebhookEndpoint): WebhookEndpointView {
  const { secretCiphertext: _omit, ...rest } = e;
  void _omit;
  return { ...rest, events: e.events.filter((x): x is WebhookEventType => (WEBHOOK_EVENT_TYPES as readonly string[]).includes(x)) };
}

function validateEvents(events: string[]): WebhookEventType[] {
  const uniq = [...new Set(events)];
  if (uniq.length === 0) throw new WebhookInputError("Choose at least one event");
  const bad = uniq.find((e) => !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(e));
  if (bad) throw new WebhookInputError(`Unknown event: ${bad}`);
  return uniq as WebhookEventType[];
}

const ctxOf = (tenantId: string, audit: AuditActorInput) =>
  ({ tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint ?? emptyFingerprint() });
/** Audit names the HOST only: receivers often embed a token in the path or query. */
const metaOf = (audit: AuditActorInput, url: string, extra: Record<string, unknown> = {}) =>
  ({ host: safeHost(url), roleKey: audit.roleKey ?? null, ...extra });

const ACK_REQUIRED = "Tick the box to confirm you understand which customer personal data this endpoint will receive";

/**
 * Creating an endpoint that receives order events hands customer personal
 * data to a third party: the owner must have been shown what each event
 * contains and acknowledged it (`personalDataAcknowledged`). Contact fields
 * (name, phone, email, address) are excluded unless `includeCustomerContact`.
 */
export async function createWebhookEndpoint(
  tenantId: string,
  input: {
    url: string; description?: string | null; events: string[];
    includeCustomerContact?: boolean; personalDataAcknowledged?: boolean;
  },
  audit: AuditActorInput,
  resolver?: Resolver,
): Promise<{ endpoint: WebhookEndpointView; secret: string }> {
  const url = (await assertSafeWebhookUrl(input.url.trim(), resolver)).toString();
  const events = validateEvents(input.events);
  const includeCustomerContact = input.includeCustomerContact === true;
  const carriesPersonalData = events.some(eventCarriesPersonalData);
  if (carriesPersonalData && input.personalDataAcknowledged !== true) throw new WebhookInputError(ACK_REQUIRED);
  const description = input.description?.trim().slice(0, 200) || null;
  const secret = generateSigningSecret();
  const secretCiphertext = encryptSecret(secret);
  return withTenant(tenantId, async (tx) => {
    const [{ n }] = await tx.select({ n: count() }).from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId));
    if (Number(n) >= MAX_ENDPOINTS) throw new WebhookInputError(`At most ${MAX_ENDPOINTS} webhook endpoints`);
    const [row] = await tx.insert(webhookEndpoints).values({
      tenantId, url, description, events, secretCiphertext, includeCustomerContact, createdByUserId: audit.actorUserId ?? null,
    }).returning();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.endpoint.created", entityType: "webhook_endpoint", entityId: row.id,
      summary: `Webhook endpoint ${safeHost(url)} created`,
      metadata: metaOf(audit, url, { events, includeCustomerContact, personalDataAcknowledged: carriesPersonalData }),
      actorType: audit.actorType,
    }, tx);
    return { endpoint: toView(row), secret };
  });
}

export async function listWebhookEndpoints(tenantId: string): Promise<WebhookEndpointView[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.tenantId, tenantId)).orderBy(desc(webhookEndpoints.createdAt)));
  return rows.map(toView);
}

export async function getWebhookEndpoint(tenantId: string, id: string): Promise<WebhookEndpointView> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select().from(webhookEndpoints).where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId))).limit(1));
  if (!row) throw new WebhookNotFoundError();
  return toView(row);
}

export async function updateWebhookEndpoint(
  tenantId: string, id: string,
  input: { url?: string; description?: string | null; events?: string[] },
  audit: AuditActorInput, resolver?: Resolver,
): Promise<WebhookEndpointView> {
  const patch: Partial<WebhookEndpoint> = { updatedAt: new Date() };
  if (input.url !== undefined) patch.url = (await assertSafeWebhookUrl(input.url.trim(), resolver)).toString();
  if (input.events !== undefined) patch.events = validateEvents(input.events);
  if (input.description !== undefined) patch.description = input.description?.trim().slice(0, 200) || null;
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(webhookEndpoints).set(patch)
      .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId))).returning();
    if (!row) throw new WebhookNotFoundError();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.endpoint.updated", entityType: "webhook_endpoint", entityId: row.id,
      summary: `Webhook endpoint ${safeHost(row.url)} updated`,
      metadata: metaOf(audit, row.url, { events: row.events, fields: Object.keys(input) }), actorType: audit.actorType,
    }, tx);
    return toView(row);
  });
}

export async function setWebhookEndpointEnabled(tenantId: string, id: string, enabled: boolean, audit: AuditActorInput): Promise<WebhookEndpointView> {
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(webhookEndpoints)
      .set(enabled
        ? { status: "active", disabledReason: null, consecutiveFailures: 0, updatedAt: new Date() }
        : { status: "disabled", disabledReason: "Disabled by owner", updatedAt: new Date() })
      .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId))).returning();
    if (!row) throw new WebhookNotFoundError();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: enabled ? "webhook.endpoint.enabled" : "webhook.endpoint.disabled", entityType: "webhook_endpoint", entityId: row.id,
      summary: `Webhook endpoint ${safeHost(row.url)} ${enabled ? "enabled" : "disabled"}`, metadata: metaOf(audit, row.url), actorType: audit.actorType,
    }, tx);
    return toView(row);
  });
}

/** Per-endpoint switch for customer contact fields; turning them ON needs the owner's acknowledgement again. */
export async function setWebhookEndpointContact(
  tenantId: string, id: string, include: boolean, audit: AuditActorInput, opts: { personalDataAcknowledged?: boolean } = {},
): Promise<WebhookEndpointView> {
  if (include && opts.personalDataAcknowledged !== true) throw new WebhookInputError(ACK_REQUIRED);
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(webhookEndpoints)
      .set({ includeCustomerContact: include, updatedAt: new Date() })
      .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId))).returning();
    if (!row) throw new WebhookNotFoundError();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.endpoint.contact_fields_changed", entityType: "webhook_endpoint", entityId: row.id,
      summary: `Webhook endpoint ${safeHost(row.url)} ${include ? "now receives" : "no longer receives"} customer contact fields`,
      metadata: metaOf(audit, row.url, { includeCustomerContact: include, personalDataAcknowledged: include }), actorType: audit.actorType,
    }, tx);
    return toView(row);
  });
}

export async function deleteWebhookEndpoint(tenantId: string, id: string, audit: AuditActorInput): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const [row] = await tx.delete(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, id), eq(webhookEndpoints.tenantId, tenantId))).returning();
    if (!row) throw new WebhookNotFoundError();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.endpoint.deleted", entityType: "webhook_endpoint", entityId: row.id,
      summary: `Webhook endpoint ${safeHost(row.url)} deleted`, metadata: metaOf(audit, row.url), actorType: audit.actorType,
    }, tx);
  });
}

export type DeliveryRow = {
  id: string; eventId: string; eventType: string; status: string; attempts: number;
  lastStatusCode: number | null; lastError: string | null; lastAttemptAt: Date | null; nextAttemptAt: Date;
  isTest: boolean; createdAt: Date;
};

export async function listDeliveries(tenantId: string, endpointId: string, limit = 50): Promise<DeliveryRow[]> {
  return withTenant(tenantId, (tx) =>
    tx.select({
      id: webhookDeliveries.id, eventId: webhookDeliveries.eventId, eventType: webhookEvents.type,
      status: webhookDeliveries.status, attempts: webhookDeliveries.attempts,
      lastStatusCode: webhookDeliveries.lastStatusCode, lastError: webhookDeliveries.lastError,
      lastAttemptAt: webhookDeliveries.lastAttemptAt, nextAttemptAt: webhookDeliveries.nextAttemptAt,
      isTest: webhookDeliveries.isTest, createdAt: webhookDeliveries.createdAt,
    })
      .from(webhookDeliveries)
      .innerJoin(webhookEvents, eq(webhookEvents.id, webhookDeliveries.eventId))
      .where(and(eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.endpointId, endpointId)))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(limit));
}

export async function listAttempts(tenantId: string, deliveryIds: string[]) {
  if (deliveryIds.length === 0) return [];
  return withTenant(tenantId, (tx) =>
    tx.select().from(webhookDeliveryAttempts)
      .where(inArray(webhookDeliveryAttempts.deliveryId, deliveryIds))
      .orderBy(desc(webhookDeliveryAttempts.createdAt)));
}

/** Owner's "Send test event": one `webhook.test` delivery, attempted now, never retried. */
export async function sendTestEvent(
  tenantId: string, endpointId: string, audit: AuditActorInput, transport: WebhookTransport,
): Promise<WebhookResponse> {
  const claimed = await withTenant(tenantId, async (tx) => {
    const [ep] = await tx.select().from(webhookEndpoints)
      .where(and(eq(webhookEndpoints.id, endpointId), eq(webhookEndpoints.tenantId, tenantId))).limit(1);
    if (!ep) throw new WebhookNotFoundError();
    const [event] = await tx.insert(webhookEvents).values({
      tenantId, type: TEST_EVENT_TYPE, payload: { message: "This is a test event from ServeOS." },
    }).returning();
    const [d] = await tx.insert(webhookDeliveries).values({
      tenantId, endpointId, eventId: event.id, isTest: true, status: "sending",
    }).returning();
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.endpoint.test_sent", entityType: "webhook_endpoint", entityId: ep.id,
      summary: `Test event sent to ${safeHost(ep.url)}`, metadata: metaOf(audit, ep.url, { deliveryId: d.id }), actorType: audit.actorType,
    }, tx);
    return { id: d.id, endpointId, eventId: event.id, attempts: 0, isTest: true };
  });
  return attemptDelivery(tenantId, claimed, transport);
}

/** Owner's "Retry" on a failed or dead delivery: a fresh attempt budget, attempted now. */
export async function retryDelivery(
  tenantId: string, deliveryId: string, audit: AuditActorInput, transport: WebhookTransport,
): Promise<WebhookResponse> {
  const claimed = await withTenant(tenantId, async (tx) => {
    const [row] = await tx.update(webhookDeliveries)
      .set({ status: "sending", attempts: 0, nextAttemptAt: new Date(Date.now() + 5 * 60_000) })
      .where(and(
        eq(webhookDeliveries.id, deliveryId), eq(webhookDeliveries.tenantId, tenantId),
        inArray(webhookDeliveries.status, ["failed", "dead"]),
      ))
      .returning();
    if (!row) throw new WebhookNotFoundError("Failed delivery");
    const [ep] = await tx.select().from(webhookEndpoints).where(eq(webhookEndpoints.id, row.endpointId)).limit(1);
    if (!ep || ep.status !== "active") throw new WebhookInputError("Re-enable the endpoint before retrying");
    const [ev] = await tx.select({ purgedAt: webhookEvents.payloadPurgedAt }).from(webhookEvents).where(eq(webhookEvents.id, row.eventId)).limit(1);
    if (!ev || ev.purgedAt) throw new WebhookInputError("This event's data was deleted after 30 days, so it can't be sent again");
    await recordAuditEvent(ctxOf(tenantId, audit), {
      action: "webhook.delivery.retried", entityType: "webhook_delivery", entityId: row.id,
      summary: `Webhook delivery retried to ${safeHost(ep.url)}`, metadata: metaOf(audit, ep.url, { eventId: row.eventId }), actorType: audit.actorType,
    }, tx);
    return { id: row.id, endpointId: row.endpointId, eventId: row.eventId, attempts: 0, isTest: row.isTest };
  });
  return attemptDelivery(tenantId, claimed, transport);
}

/**
 * What the dashboard shows for a failed attempt. The stored value is a short
 * class; anything connection-level reads "could not connect" — never a raw
 * socket error code, which would let an owner probe what sits behind a host.
 */
export function deliveryErrorLabel(error: string | null): string {
  if (!error) return "failed";
  if (error === "timeout") return "timed out";
  if (error.startsWith("connection_error")) return "could not connect";
  if (error.startsWith("http_")) return `HTTP ${error.slice(5)}`;
  const known: Record<string, string> = {
    blocked_address: "address not allowed", https_required: "https required", invalid_url: "invalid URL",
    port_not_allowed: "port not allowed", secret_unavailable: "signing secret unavailable",
    endpoint_missing: "endpoint deleted", payload_purged: "event data deleted after 30 days",
  };
  return known[error] ?? "failed";
}
