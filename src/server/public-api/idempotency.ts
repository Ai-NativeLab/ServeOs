import { and, eq, isNull, lt } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { apiIdempotencyKeys, apiKeys } from "./schema";
import { PublicApiError } from "./errors";
import type { PersonalDataView } from "./pii-reads";

const ABANDONED_MS = 5 * 60_000;
const RETAIN_MS = 24 * 60 * 60_000;

export type IdempotencyBegin =
  | { kind: "proceed"; recordId: string }
  | { kind: "replay"; status: number; body: unknown; personalData: PersonalDataView | null };

/**
 * Claims `(apiKeyId, key)` for this request, or tells the caller to replay.
 * The domain write and the stored response are separate transactions (the
 * catalog/ordering services own theirs); a crash between them leaves an
 * in-flight row that becomes retakeable after 5 minutes (spec §7).
 */
export async function beginIdempotent(
  tenantId: string, apiKeyId: string, key: string, requestHash: string, now = new Date(),
): Promise<IdempotencyBegin> {
  return withTenant(tenantId, async (tx) => {
    const [inserted] = await tx.insert(apiIdempotencyKeys)
      .values({ tenantId, apiKeyId, idempotencyKey: key, requestHash, createdAt: now })
      .onConflictDoNothing()
      .returning({ id: apiIdempotencyKeys.id });
    if (inserted) return { kind: "proceed", recordId: inserted.id };

    const [row] = await tx.select().from(apiIdempotencyKeys)
      .where(and(eq(apiIdempotencyKeys.apiKeyId, apiKeyId), eq(apiIdempotencyKeys.idempotencyKey, key)))
      .for("update")
      .limit(1);
    if (!row) throw new PublicApiError(409, "idempotency_in_progress", "A request with this Idempotency-Key is still being processed.");
    // Retention is 24 hours whether or not the sweep has run: an older record
    // is neither replayed nor a reason to refuse — this request starts afresh.
    if (now.getTime() - row.createdAt.getTime() >= RETAIN_MS) {
      const [fresh] = await tx.update(apiIdempotencyKeys)
        .set({ requestHash, responseStatus: null, responseBody: null, piiView: null, createdAt: now })
        .where(eq(apiIdempotencyKeys.id, row.id))
        .returning({ id: apiIdempotencyKeys.id });
      return { kind: "proceed", recordId: fresh.id };
    }
    if (row.requestHash !== requestHash) {
      throw new PublicApiError(422, "idempotency_key_reused", "This Idempotency-Key was already used for a different request.");
    }
    if (row.responseStatus !== null) {
      return { kind: "replay", status: row.responseStatus, body: row.responseBody, personalData: row.piiView ?? null };
    }
    if (now.getTime() - row.createdAt.getTime() >= ABANDONED_MS) {
      const [retaken] = await tx.update(apiIdempotencyKeys)
        .set({ createdAt: now })
        .where(and(eq(apiIdempotencyKeys.id, row.id), isNull(apiIdempotencyKeys.responseStatus)))
        .returning({ id: apiIdempotencyKeys.id });
      if (retaken) return { kind: "proceed", recordId: retaken.id };
    }
    throw new PublicApiError(409, "idempotency_in_progress", "A request with this Idempotency-Key is still being processed.");
  });
}

export async function completeIdempotent(
  tenantId: string, recordId: string, status: number, body: unknown, personalData: PersonalDataView | null = null,
): Promise<void> {
  await withTenant(tenantId, (tx) =>
    tx.update(apiIdempotencyKeys)
      .set({ responseStatus: status, responseBody: body as Record<string, unknown>, piiView: personalData })
      .where(eq(apiIdempotencyKeys.id, recordId)),
  );
}

/** A 5xx / 429 is not a result worth replaying: free the key for a retry. */
export async function releaseIdempotent(tenantId: string, recordId: string): Promise<void> {
  await withTenant(tenantId, (tx) => tx.delete(apiIdempotencyKeys).where(eq(apiIdempotencyKeys.id, recordId)));
}

/** Housekeeping for the worker tick. The table is FORCE RLS, so sweep per tenant that has keys. */
export async function sweepIdempotencyKeys(now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - RETAIN_MS);
  const tenantsWithKeys = await db.selectDistinct({ tenantId: apiKeys.tenantId }).from(apiKeys);
  for (const { tenantId } of tenantsWithKeys) {
    await withTenant(tenantId, (tx) =>
      tx.delete(apiIdempotencyKeys).where(lt(apiIdempotencyKeys.createdAt, cutoff)),
    );
  }
}
