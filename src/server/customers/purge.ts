import { lt } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { tenants } from "@/server/tenancy/schema";
import { LONGEST_RATE_WINDOW_MS } from "./limits";
import { customerOtpCodes, customerRateEvents, customerTokens } from "./schema";

/** How long an expired link or code is kept before it is deleted. */
const EXPIRED_GRACE_MS = 24 * 60 * 60_000;
/** Limit records are kept for twice the longest window any rule counts over. */
const RATE_EVENT_RETENTION_MS = 2 * LONGEST_RATE_WINDOW_MS;

export type CustomerPurgeResult = { tokens: number; codes: number; rateEvents: number };

/**
 * Housekeeping for customer accounts (R7), run on the daily scheduled tick:
 * deletes reset/verification links and phone codes that expired more than a
 * day ago, and limit records older than any limit still counts — which is
 * also what removes the client addresses those records hold. Nothing here is
 * needed once it is this old: a dead link proves nothing, and the limits only
 * look back a day.
 *
 * The tables are FORCE RLS, so it goes store by store, and leaves one summary
 * event in a store's audit trail when (and only when) it removed something.
 */
export async function purgeCustomerSecurityData(now: Date = new Date()): Promise<CustomerPurgeResult> {
  const total: CustomerPurgeResult = { tokens: 0, codes: 0, rateEvents: 0 };
  const expiredBefore = new Date(now.getTime() - EXPIRED_GRACE_MS);
  const eventsBefore = new Date(now.getTime() - RATE_EVENT_RETENTION_MS);

  const stores = await db.select({ id: tenants.id }).from(tenants);
  for (const store of stores) {
    const removed = await withTenant(store.id, async (tx) => {
      const tokens = await tx.delete(customerTokens).where(lt(customerTokens.expiresAt, expiredBefore)).returning({ id: customerTokens.id });
      const codes = await tx.delete(customerOtpCodes).where(lt(customerOtpCodes.expiresAt, expiredBefore)).returning({ id: customerOtpCodes.id });
      const rateEvents = await tx.delete(customerRateEvents).where(lt(customerRateEvents.createdAt, eventsBefore)).returning({ id: customerRateEvents.id });
      const counts = { tokens: tokens.length, codes: codes.length, rateEvents: rateEvents.length };
      if (counts.tokens + counts.codes + counts.rateEvents > 0) {
        await recordAuditEvent({ tenantId: store.id, actorUserId: null, fingerprint: emptyFingerprint() }, {
          action: "customer.security_data_purged",
          entityType: "customer",
          entityId: "security_data",
          summary: `Purged ${counts.tokens} expired links, ${counts.codes} expired codes and ${counts.rateEvents} old limit records`,
          metadata: counts,
          actorType: "system",
        }, tx);
      }
      return counts;
    });
    total.tokens += removed.tokens;
    total.codes += removed.codes;
    total.rateEvents += removed.rateEvents;
  }
  return total;
}
