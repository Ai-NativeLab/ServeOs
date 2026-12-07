import { and, eq, isNull, lte, notInArray } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { toWhatsappId } from "@/lib/phone";
import { missedOrders, isProtectionRefusal, PROTECTION_REFUSAL_REASONS, type MissedOrder } from "./schema";
import { createRestoreLinkToken } from "./service";
import { claimPlatformSlot } from "./platform-ledger";

/**
 * Who can deliver a missed-order follow-up (spec §5). The real sender needs
 * WhatsApp connect (R3): an approved template — the shopper never messaged the
 * store, so the free 24-hour window is closed — and the opt-out records. Until
 * R3 merges, `notConnectedSender` is the only implementation and every due
 * follow-up is skipped as `whatsapp_not_connected`.
 *
 * A sender cannot send on its own say-so (review fix): `send` takes a
 * `FollowUpPermit`, and only `grantFollowUpPermit` makes one — after checking
 * that the store's own order protection did not refuse the attempt (G6), that
 * the consent was given in the very checkout session that entered the
 * phone, that the sender reports no opt-out, and that the number has had no
 * follow-up from ANY store in the last 24 hours (the slot is claimed in the
 * platform ledger before the send, so a failed send still counts).
 * An implementation can confirm what it was handed with `isFollowUpPermit`.
 */
export type FollowUpAvailability = "ready" | "not_connected" | "opted_out";

declare const permitBrand: unique symbol;
/** Proof that every send rule held for this record and number, just now. */
export type FollowUpPermit = Readonly<{ tenantId: string; missedOrderId: string; waId: string }> & { readonly [permitBrand]: true };

export interface FollowUpSender {
  availability(tenantId: string, waId: string): Promise<FollowUpAvailability>;
  /** Sends the one follow-up the permit allows; returns the provider's message id. */
  send(permit: FollowUpPermit, message: { restoreUrl: string; locale: "en" | "ar"; customerName: string | null }): Promise<string>;
}

/** Why no permit was granted; stored as the record's `follow_up_skip_reason`. */
export type FollowUpRefusal = "no_consent" | "consent_other_session" | "opted_out" | "whatsapp_not_connected" | "number_recently_contacted"
  | "protection_refusal";

/** At most this many follow-ups per WhatsApp number in this window, across all stores. */
export const FOLLOW_UPS_PER_NUMBER = { windowMs: 24 * 60 * 60 * 1000, max: 1 };

const granted = new WeakSet<object>();

export function isFollowUpPermit(value: unknown): value is FollowUpPermit {
  return typeof value === "object" && value !== null && granted.has(value);
}

export async function grantFollowUpPermit(
  sender: FollowUpSender, tenantId: string,
  row: Pick<MissedOrder, "id" | "reason" | "whatsappConsent" | "sessionId" | "consentSessionId">, waId: string, now = new Date(),
): Promise<{ permit: FollowUpPermit } | { refused: FollowUpRefusal }> {
  // The store's own protection refused this attempt (G6 review fix): a
  // blocked number, the daily limit, a failed phone code or a suspected bot.
  if (isProtectionRefusal(row.reason)) return { refused: "protection_refusal" };
  if (!row.whatsappConsent) return { refused: "no_consent" };
  if (!row.sessionId || row.consentSessionId !== row.sessionId) return { refused: "consent_other_session" };
  const availability = await sender.availability(tenantId, waId);
  if (availability === "opted_out") return { refused: "opted_out" };
  if (availability !== "ready") return { refused: "whatsapp_not_connected" };
  if (!(await claimPlatformSlot("missed_follow_up_number", waId, FOLLOW_UPS_PER_NUMBER, now))) {
    return { refused: "number_recently_contacted" };
  }
  const permit = Object.freeze({ tenantId, missedOrderId: row.id, waId }) as FollowUpPermit;
  granted.add(permit);
  return { permit };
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
      notInArray(missedOrders.reason, [...PROTECTION_REFUSAL_REASONS]),
      lte(missedOrders.followUpDueAt, now), isNull(missedOrders.followedUpAt), isNull(missedOrders.followUpSkipReason),
    )).limit(opts.limitPerTenant ?? 50));
    for (const row of due) {
      const waId = toWhatsappId(row.phone, store.country);
      const grant: Awaited<ReturnType<typeof grantFollowUpPermit>> = waId
        ? await grantFollowUpPermit(sender, store.id, row, waId, now)
        : { refused: "whatsapp_not_connected" };
      if ("refused" in grant) {
        await withTenant(store.id, (tx) => tx.update(missedOrders)
          .set({ followUpSkipReason: grant.refused, updatedAt: now })
          .where(eq(missedOrders.id, row.id)));
        out.skipped++;
        continue;
      }
      try {
        const token = await createRestoreLinkToken(store.id, row.id, undefined, now);
        const wamid = await sender.send(grant.permit, {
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
