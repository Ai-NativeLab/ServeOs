import { and, eq, gt, sql } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { notifications } from "@/server/notifications/schema";
import { notify } from "@/server/notifications/service";
import type { TrackingRelayProviderName } from "./schema";

const ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;
const ENTITY_TYPE = "tracking_relay";

/**
 * The cause an alert is deduplicated on: the vendor plus the error's leading
 * token ("HTTP 400", "code 40001", "credentials_unreadable",
 * "retries_exhausted") — never the vendor's free text, which can vary per
 * event and must not defeat the once-a-day rule.
 */
export function relayFailureCause(provider: TrackingRelayProviderName, error: string): string {
  return `${provider}:${error.split(":")[0].trim().slice(0, 60)}`;
}

/**
 * Tells the owner a purchase did not reach a vendor — at most once per cause
 * per 24 hours, so an expired token on a busy store is one alert, not one per
 * order. Runs on the caller's tenant transaction; an advisory lock on (tenant,
 * cause) keeps two concurrent drains from both alerting.
 */
export async function alertRelayFailureOnce(
  tx: Tx,
  tenantId: string,
  input: { cause: string; vendor: string; lastError: string },
): Promise<boolean> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`tracking-alert:${tenantId}:${input.cause}`}, 0))`);
  const [recent] = await tx.select({ id: notifications.id }).from(notifications).where(and(
    eq(notifications.tenantId, tenantId),
    eq(notifications.entityType, ENTITY_TYPE),
    eq(notifications.entityId, input.cause),
    gt(notifications.createdAt, new Date(Date.now() - ALERT_WINDOW_MS)),
  )).limit(1);
  if (recent) return false;
  await notify({ tenantId }, {
    type: "system_alert",
    severity: "warning",
    title: `Purchases are not reaching ${input.vendor}`,
    body: `A purchase event could not be sent to ${input.vendor} and will not be retried (${input.lastError}). `
      + "Check the token and pixel in Settings → Tracking. Further failures for the same reason today are recorded without another alert.",
    entityType: ENTITY_TYPE,
    entityId: input.cause,
    targets: [{ role: "owner" }],
    channels: ["in_app"],
  }, tx);
  return true;
}
