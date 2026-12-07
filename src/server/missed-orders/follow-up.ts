import { and, eq, isNull, lte } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { toWhatsappId } from "@/lib/phone";
import { missedOrders, type MissedOrder } from "./schema";
import { createRestoreLinkToken } from "./service";

/**
 * Who can deliver a missed-order follow-up (spec §5). The real sender needs
 * WhatsApp connect (R3): an approved template — the shopper never messaged the
 * store, so the free 24-hour window is closed — and the opt-out records. Until
 * R3 merges, `notConnectedSender` is the only implementation and every due
 * follow-up is skipped as `whatsapp_not_connected`.
 */
export type FollowUpAvailability = "ready" | "not_connected" | "opted_out";
export interface FollowUpSender {
  availability(tenantId: string, waId: string): Promise<FollowUpAvailability>;
  /** Sends the one follow-up; returns the provider's message id. */
  send(tenantId: string, waId: string, message: { restoreUrl: string; locale: "en" | "ar"; customerName: string | null }): Promise<string>;
}

export const notConnectedSender: FollowUpSender = {
  availability: async () => "not_connected",
  send: async () => {
    throw new Error("WhatsApp connect (R3) is not available on this build");
  },
};

export type DrainResult = { sent: number; skipped: number; failed: number };

/**
 * Sends each due follow-up once (spec §5): consented, still open, not yet
 * followed up or skipped, due time passed. A record is never retried: `sent`
 * moves it to `followed_up`; anything else stamps the skip reason.
 */
export async function drainMissedOrderFollowUps(
  sender: FollowUpSender,
  opts: { now?: Date; restoreUrl: (tenantSlug: string, token: string) => string; limitPerTenant?: number },
): Promise<DrainResult> {
  const now = opts.now ?? new Date();
  const out: DrainResult = { sent: 0, skipped: 0, failed: 0 };
  const stores = await db.select({ id: tenants.id, slug: tenants.slug, country: tenants.country }).from(tenants);
  for (const store of stores) {
    const due: MissedOrder[] = await withTenant(store.id, (tx) => tx.select().from(missedOrders).where(and(
      eq(missedOrders.status, "open"), eq(missedOrders.whatsappConsent, true),
      lte(missedOrders.followUpDueAt, now), isNull(missedOrders.followedUpAt), isNull(missedOrders.followUpSkipReason),
    )).limit(opts.limitPerTenant ?? 50));
    for (const row of due) {
      const waId = toWhatsappId(row.phone, store.country);
      const availability = waId ? await sender.availability(store.id, waId) : "not_connected";
      if (availability !== "ready") {
        await withTenant(store.id, (tx) => tx.update(missedOrders)
          .set({ followUpSkipReason: availability === "opted_out" ? "opted_out" : "whatsapp_not_connected", updatedAt: now })
          .where(eq(missedOrders.id, row.id)));
        out.skipped++;
        continue;
      }
      try {
        const token = await createRestoreLinkToken(store.id, row.id, undefined, now);
        const wamid = await sender.send(store.id, waId, {
          restoreUrl: opts.restoreUrl(store.slug, token), locale: row.source.locale ?? "ar", customerName: row.customerName,
        });
        await withTenant(store.id, async (tx) => {
          await tx.update(missedOrders).set({ status: "followed_up", followedUpAt: now, updatedAt: now }).where(eq(missedOrders.id, row.id));
          await recordAuditEvent({ tenantId: store.id, branchId: row.branchId, actorUserId: null, fingerprint: emptyFingerprint() }, {
            action: "missed_order.followed_up", entityType: "missed_order", entityId: row.id,
            summary: "Missed-order follow-up sent on WhatsApp", metadata: { wamid }, actorType: "system",
          }, tx);
        });
        out.sent++;
      } catch {
        // One follow-up per record: a failed send is recorded, never retried.
        await withTenant(store.id, (tx) => tx.update(missedOrders)
          .set({ followUpSkipReason: "send_failed", updatedAt: now }).where(eq(missedOrders.id, row.id)));
        out.failed++;
      }
    }
  }
  return out;
}
