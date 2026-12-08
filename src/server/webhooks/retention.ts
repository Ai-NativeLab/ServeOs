import { and, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { webhookEvents } from "./schema";

/**
 * Webhook event payloads hold customer personal data (order events). They
 * are kept long enough for every retry and a manual Retry from the delivery
 * log, then emptied: the event row and its delivery history stay (type,
 * status codes, timings), the data does not. Delivery attempts never store a
 * request or response body, so there is nothing to purge there.
 */
export const PAYLOAD_RETENTION_DAYS = 30;

/** Worker housekeeping. FORCE RLS, so per tenant; one tenant's failure skips only that tenant. */
export async function purgeWebhookPayloads(now = new Date()): Promise<{ purged: number }> {
  const cutoff = new Date(now.getTime() - PAYLOAD_RETENTION_DAYS * 24 * 60 * 60_000);
  const ids = (await db.select({ id: tenants.id }).from(tenants)).map((t) => t.id);
  let purged = 0;
  for (const tenantId of ids) {
    try {
      const rows = await withTenant(tenantId, (tx) => tx.update(webhookEvents)
        .set({ payload: sql`'{}'::jsonb`, payloadPurgedAt: now })
        .where(and(lt(webhookEvents.createdAt, cutoff), isNull(webhookEvents.payloadPurgedAt)))
        .returning({ id: webhookEvents.id }));
      purged += rows.length;
    } catch (e) {
      console.error(`[webhooks] payload purge failed for tenant ${tenantId}: ${e instanceof Error ? e.name : "error"}`);
    }
  }
  return { purged };
}
