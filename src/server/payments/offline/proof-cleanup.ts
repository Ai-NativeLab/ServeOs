import { and, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { paymentProofUploads } from "./proof.schema";
import { deleteProofObjects } from "./proof-storage";
import { PROOF_UNATTACHED_TTL_MS } from "./proof-limits";

/**
 * Deletes payment receipts nobody will ever look at: uploads never attached
 * to an order after 24 hours (an abandoned checkout), and uploads the shopper
 * replaced with a different image. A receipt attached to an order is kept.
 *
 * Runs on the daily scheduled tick (`/api/notifications/worker`), the same way
 * the outbox drains do: every store in turn, each inside its own tenant scope.
 * The storage object goes first and the ledger row only after storage
 * confirmed — a failed delete leaves the row, and the next run retries it.
 *
 * One summary audit event per store per run that purged something; never one
 * per file (the files are anonymous uploads — see proof-upload.ts).
 */
export async function purgeStalePaymentProofs(
  opts: { now?: Date; fetchImpl?: typeof fetch; batchSize?: number } = {},
): Promise<{ deleted: number; failed: number }> {
  const now = opts.now ?? new Date();
  const batchSize = opts.batchSize ?? 500;
  const cutoff = new Date(now.getTime() - PROOF_UNATTACHED_TTL_MS);
  let deleted = 0;
  let failed = 0;

  const allTenants = await db.select({ id: tenants.id }).from(tenants);
  for (const t of allTenants) {
    const stale = await withTenant(t.id, (tx) =>
      tx.select({ id: paymentProofUploads.id, path: paymentProofUploads.path }).from(paymentProofUploads)
        .where(and(
          isNull(paymentProofUploads.orderId),
          isNull(paymentProofUploads.attachedAt),
          or(isNotNull(paymentProofUploads.replacedAt), lt(paymentProofUploads.createdAt, cutoff)),
        ))
        .limit(batchSize));
    if (stale.length === 0) continue;

    const gone = await deleteProofObjects(stale.map((r) => r.path), opts.fetchImpl);
    if (!gone) {
      failed += stale.length;
      continue;
    }
    await withTenant(t.id, async (tx) => {
      await tx.delete(paymentProofUploads).where(and(
        inArray(paymentProofUploads.id, stale.map((r) => r.id)),
        // Never a row an order claimed between the read and this delete.
        isNull(paymentProofUploads.orderId),
      ));
      await recordAuditEvent(
        { tenantId: t.id, actorUserId: null, fingerprint: emptyFingerprint() },
        {
          action: "payment.proofs_purged", entityType: "payment_proof", entityId: t.id,
          summary: `Purged ${stale.length} unattached payment receipt(s)`,
          metadata: { count: stale.length },
          actorType: "system",
        },
        tx,
      );
    });
    deleted += stale.length;
  }
  return { deleted, failed };
}
