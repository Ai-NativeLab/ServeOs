import { and, inArray, isNotNull, lt, or } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { orderAttribution, trackingEventOutbox } from "./schema";

/**
 * Retention for G1's personal data (spec D17). DEFAULTS for the owner to
 * confirm, not legal advice:
 *  - the shopper's IP address and user agent on an order's attribution are
 *    cleared after ATTRIBUTION_CONTEXT_RETENTION_DAYS (the campaign, source and
 *    visitor id stay — they are the merchant's own reporting);
 *  - a relay payload that is finished with (`sent`, `abandoned`, `skipped`) is
 *    deleted after OUTBOX_RETENTION_DAYS. Rows still queued or retrying are kept.
 */
export const ATTRIBUTION_CONTEXT_RETENTION_DAYS = 90;
export const OUTBOX_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export type TrackingPurgeResult = { attributionsCleared: number; outboxDeleted: number };

/**
 * Run on the daily scheduled tick (`/api/notifications/worker`). The tables
 * are FORCE RLS, so it goes store by store, and leaves one summary event in a
 * store's audit trail when (and only when) it changed something.
 */
export async function purgeTrackingData(now: Date = new Date()): Promise<TrackingPurgeResult> {
  const total: TrackingPurgeResult = { attributionsCleared: 0, outboxDeleted: 0 };
  const contextBefore = new Date(now.getTime() - ATTRIBUTION_CONTEXT_RETENTION_DAYS * DAY_MS);
  const outboxBefore = new Date(now.getTime() - OUTBOX_RETENTION_DAYS * DAY_MS);

  const stores = await db.select({ id: tenants.id }).from(tenants);
  for (const store of stores) {
    const counts = await withTenant(store.id, async (tx) => {
      const cleared = await tx.update(orderAttribution)
        .set({ clientIp: null, userAgent: null })
        .where(and(
          lt(orderAttribution.createdAt, contextBefore),
          or(isNotNull(orderAttribution.clientIp), isNotNull(orderAttribution.userAgent)),
        ))
        .returning({ id: orderAttribution.id });
      const deleted = await tx.delete(trackingEventOutbox)
        .where(and(
          inArray(trackingEventOutbox.status, ["sent", "abandoned", "skipped"]),
          lt(trackingEventOutbox.createdAt, outboxBefore),
        ))
        .returning({ id: trackingEventOutbox.id });
      const c = { attributionsCleared: cleared.length, outboxDeleted: deleted.length };
      if (c.attributionsCleared + c.outboxDeleted > 0) {
        await recordAuditEvent({ tenantId: store.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "tracking.data_purged",
          entityType: "settings",
          entityId: "tracking",
          summary: `Cleared the IP address and browser of ${c.attributionsCleared} orders older than ${ATTRIBUTION_CONTEXT_RETENTION_DAYS} days; deleted ${c.outboxDeleted} finished ad-platform events older than ${OUTBOX_RETENTION_DAYS} days`,
          metadata: c,
          actorType: "system",
        }, tx);
      }
      return c;
    });
    total.attributionsCleared += counts.attributionsCleared;
    total.outboxDeleted += counts.outboxDeleted;
  }
  return total;
}
