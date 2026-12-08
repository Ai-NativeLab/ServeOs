import { asc, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { apiKeys, apiPiiReads } from "./schema";

/** What a response exposed: never values, only which records and which fields. */
export type PersonalDataView = { entityType: "order" | "customer"; ids: string[]; fields: string[] };

/**
 * The request path's half of the personal-data audit: one plain INSERT into a
 * tenant table — no hash-chain append, so no per-tenant advisory lock (the one
 * placeOrder holds while numbering an order). An integrator polling /orders
 * never queues behind checkout, and checkout never queues behind it.
 */
export async function queueApiPiiRead(
  read: {
    tenantId: string; apiKeyId: string; keyPrefix: string; requestId: string;
    view: PersonalDataView; fingerprint: AuditFingerprint; replayed?: boolean;
  },
): Promise<void> {
  if (read.view.ids.length === 0) return;
  await withTenant(read.tenantId, (tx) => tx.insert(apiPiiReads).values({
    tenantId: read.tenantId, apiKeyId: read.apiKeyId, keyPrefix: read.keyPrefix, requestId: read.requestId,
    entityType: read.view.entityType, entityIds: read.view.ids, fields: read.view.fields,
    replayed: read.replayed ?? false, fingerprint: read.fingerprint as unknown as Record<string, unknown>,
  }));
}

const FLUSH_BATCH = 500;

/**
 * The worker's half: fold pending reads into the audit chain, ONE
 * `customer.pii_viewed` per request (entity ids and field names, never the
 * values, the rule recordCustomerPiiView follows for staff), then delete them.
 * One transaction per tenant batch takes the chain lock once for all of them.
 */
export async function flushApiPiiReads(): Promise<{ recorded: number }> {
  const tenantsWithKeys = await db.selectDistinct({ tenantId: apiKeys.tenantId }).from(apiKeys);
  let recorded = 0;
  for (const { tenantId } of tenantsWithKeys) {
    try {
      recorded += await withTenant(tenantId, async (tx) => {
        const rows = await tx.select().from(apiPiiReads).orderBy(asc(apiPiiReads.createdAt)).limit(FLUSH_BATCH).for("update", { skipLocked: true });
        for (const r of rows) {
          const n = r.entityIds.length;
          await recordAuditEvent(
            { tenantId, actorUserId: null, fingerprint: r.fingerprint as unknown as AuditFingerprint },
            {
              action: "customer.pii_viewed",
              entityType: r.entityType,
              entityId: n === 1 ? r.entityIds[0] : "list",
              summary: `Customer personal data read via API key ${r.keyPrefix} (${n} ${r.entityType}${n === 1 ? "" : "s"})${r.replayed ? ", idempotent replay" : ""}`,
              metadata: {
                apiKeyId: r.apiKeyId, via: "public_api", requestId: r.requestId, entityIds: r.entityIds, fields: r.fields,
                replayed: r.replayed, readAt: r.createdAt.toISOString(),
              },
              actorType: "api_key",
            },
            tx,
          );
        }
        if (rows.length > 0) await tx.delete(apiPiiReads).where(inArray(apiPiiReads.id, rows.map((r) => r.id)));
        return rows.length;
      });
    } catch (e) {
      console.error(`[public-api] PII read flush failed for tenant ${tenantId}: ${e instanceof Error ? e.name : "error"}`);
    }
  }
  return { recorded };
}
