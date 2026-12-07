import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { orders, orderItems } from "@/server/ordering/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { validTrackingId } from "@/lib/tracking/ids";
import { purchaseEventId } from "@/lib/tracking/events";
import { purchaseFromOrder } from "@/lib/tracking/purchase";
import { orderAttribution, trackingEventOutbox, trackingSettings, type TrackingEventOutboxRow, type TrackingRelayProviderName } from "./schema";
import { hashIdentity } from "./hash";
import { loadRelayCredentials, type RelayCredentials } from "./settings";
import { SecretKeyMissingError } from "./secret-box";
import { RELAY_EVENT_NAMES, RelaySendError, type PurchaseRelayPayload, type RelayProviders } from "./providers";

export const RELAY_MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 60 * 1000;
const STALL_RECLAIM_MS = 5 * 60 * 1000;

/**
 * Queues the server-side purchase for each configured vendor, ON THE CALLER'S
 * TRANSACTION (placeOrder for `placed`, transitionStatus for `completed`), so
 * the row commits with the fact it reports. Never sends.
 *
 * Nothing is queued unless ALL of: the order is a web order; it has an
 * attribution row recording advertising CONSENT (D5 — no consent, nothing is
 * relayed); the store's purchase trigger is `moment`; the vendor has a valid id
 * and a saved token. The unique (tenant, provider, event id) index makes a
 * second call a no-op, so a purchase is relayed at most once per vendor.
 */
export async function enqueuePurchaseRelay(tx: Tx, tenantId: string, orderId: string, moment: "placed" | "completed"): Promise<number> {
  const [settings] = await tx.select().from(trackingSettings).where(eq(trackingSettings.tenantId, tenantId)).limit(1);
  if (!settings || settings.purchaseTrigger !== moment) return 0;
  const providers: TrackingRelayProviderName[] = [];
  if (settings.metaCapiTokenCipher && validTrackingId("meta", settings.metaPixelId)) providers.push("meta");
  if (settings.tiktokEventsTokenCipher && validTrackingId("tiktok", settings.tiktokPixelId)) providers.push("tiktok");
  if (providers.length === 0) return 0;

  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order || order.channel !== "web") return 0;
  const [attr] = await tx.select().from(orderAttribution).where(eq(orderAttribution.orderId, orderId)).limit(1);
  if (!attr?.adConsent) return 0;
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const [tenant] = await tx.select({ country: tenants.country, currency: tenants.currency }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);

  const purchase = purchaseFromOrder({ ...order, items });
  const identity = hashIdentity({
    email: order.customerEmail,
    phone: order.customerPhone,
    country: tenant?.country,
    externalId: order.customerId ?? order.customerPhone,
  });
  const firstSeenMs = attr.firstSeenAt?.getTime() ?? order.placedAt.getTime();
  const payload: PurchaseRelayPayload = {
    eventId: purchaseEventId(order.id),
    eventTime: Math.floor((moment === "placed" ? order.placedAt.getTime() : Date.now()) / 1000),
    orderId: order.id,
    currency: tenant?.currency ?? "EGP",
    value: purchase.value,
    items: purchase.items,
    eventSourceUrl: attr.eventSourceUrl,
    referrer: attr.referrer,
    user: {
      ...identity,
      clientIp: attr.clientIp,
      userAgent: attr.userAgent,
      // Meta's documented form, the click id unmodified (it is case-sensitive).
      fbc: attr.fbclid ? `fb.1.${firstSeenMs}.${attr.fbclid}` : null,
      fbp: attr.fbp,
      ttclid: attr.ttclid,
      ttp: attr.ttp,
    },
  };

  let queued = 0;
  for (const provider of providers) {
    const inserted = await tx.insert(trackingEventOutbox).values({
      tenantId, orderId, provider, eventName: RELAY_EVENT_NAMES[provider], eventId: payload.eventId,
      payload: payload as unknown as Record<string, unknown>,
    }).onConflictDoNothing().returning({ id: trackingEventOutbox.id });
    queued += inserted.length;
  }
  return queued;
}

export type DrainResult = { sent: number; failed: number; skipped: number };

/**
 * Delivers queued purchases: called with `after()` once a response is sent
 * (for that one tenant) and by the daily cron (every tenant). Same discipline
 * as the WhatsApp status worker: claim with FOR UPDATE SKIP LOCKED and a stall
 * deadline, exponential back-off, give up after RELAY_MAX_ATTEMPTS.
 */
export async function drainTrackingOutbox(providers: RelayProviders, opts: { tenantId?: string; limitPerTenant?: number } = {}): Promise<DrainResult> {
  const limit = opts.limitPerTenant ?? 50;
  const result: DrainResult = { sent: 0, failed: 0, skipped: 0 };
  const tenantIds = opts.tenantId ? [opts.tenantId] : (await db.select({ id: tenants.id }).from(tenants)).map((t) => t.id);

  for (const tenantId of tenantIds) {
    const claimed = await withTenant(tenantId, async (tx) => {
      const { rows } = await tx.execute<{ id: string }>(sql`
        UPDATE tracking_event_outbox SET next_attempt_at = now() + make_interval(secs => ${STALL_RECLAIM_MS / 1000})
        WHERE id IN (
          SELECT id FROM tracking_event_outbox
          WHERE status IN ('queued', 'failed') AND next_attempt_at <= now() AND attempts < ${RELAY_MAX_ATTEMPTS}
          ORDER BY next_attempt_at
          FOR UPDATE SKIP LOCKED
          LIMIT ${limit}
        )
        RETURNING id
      `);
      if (rows.length === 0) return [];
      return tx.select().from(trackingEventOutbox).where(inArray(trackingEventOutbox.id, rows.map((r) => r.id)));
    });
    if (claimed.length === 0) continue;

    let creds: RelayCredentials | null = null;
    let credsError: string | null = null;
    try {
      creds = await loadRelayCredentials(tenantId);
    } catch (e) {
      credsError = e instanceof SecretKeyMissingError ? "secret_key_missing" : "credentials_unreadable";
    }

    for (const row of claimed) {
      if (credsError) {
        await recordAttempt(tenantId, row, credsError);
        result.failed++;
        continue;
      }
      const c = row.provider === "meta" ? creds!.meta : creds!.tiktok;
      if (!c) {
        // The token or id was removed since this was queued: the owner turned it off.
        await withTenant(tenantId, (tx) => tx.update(trackingEventOutbox)
          .set({ status: "skipped", lastError: "not_configured" })
          .where(eq(trackingEventOutbox.id, row.id)));
        result.skipped++;
        continue;
      }
      try {
        const payload = row.payload as unknown as PurchaseRelayPayload;
        if (row.provider === "meta") await providers.meta.send(payload, c as NonNullable<RelayCredentials["meta"]>);
        else await providers.tiktok.send(payload, c as NonNullable<RelayCredentials["tiktok"]>);
        await markSent(tenantId, row);
        result.sent++;
      } catch (e) {
        await recordAttempt(tenantId, row, e instanceof RelaySendError ? e.message : "unexpected_error");
        result.failed++;
      }
    }
  }
  return result;
}

async function markSent(tenantId: string, row: TrackingEventOutboxRow): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx.update(trackingEventOutbox)
      .set({ status: "sent", sentAt: new Date(), attempts: row.attempts + 1, lastError: null })
      .where(and(eq(trackingEventOutbox.id, row.id), eq(trackingEventOutbox.tenantId, tenantId)));
    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "tracking.purchase_relayed", entityType: "order", entityId: row.orderId,
        summary: `Purchase sent to ${row.provider === "meta" ? "Meta" : "TikTok"}`,
        metadata: { provider: row.provider, eventId: row.eventId },
        actorType: "system",
      },
      tx,
    );
  });
}

/** A failed attempt: back off, and after the last one record the give-up. */
async function recordAttempt(tenantId: string, row: TrackingEventOutboxRow, error: string): Promise<void> {
  const attempts = row.attempts + 1;
  await withTenant(tenantId, async (tx) => {
    await tx.update(trackingEventOutbox)
      .set({ status: "failed", attempts, lastError: error.slice(0, 300), nextAttemptAt: new Date(Date.now() + 2 ** attempts * BACKOFF_BASE_MS) })
      .where(eq(trackingEventOutbox.id, row.id));
    if (attempts >= RELAY_MAX_ATTEMPTS) {
      await recordAuditEvent(
        { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
        {
          action: "tracking.relay_failed", entityType: "order", entityId: row.orderId,
          summary: `Purchase could not be sent to ${row.provider === "meta" ? "Meta" : "TikTok"} after ${attempts} attempts`,
          metadata: { provider: row.provider, eventId: row.eventId, lastError: error.slice(0, 300) },
          actorType: "system",
        },
        tx,
      );
    }
  });
}
