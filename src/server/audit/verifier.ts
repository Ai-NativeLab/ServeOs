import { asc } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "./schema";
import { hashForVersion, ZERO_HASH } from "./canonical";

export type ChainStatus =
  | { ok: true; seq: number; headHash: string }
  | { ok: false; brokenSeq: number };

/**
 * Walks a tenant's chain in seq order, recomputing each entryHash from the
 * stored fields and checking prevHash == the previous row's entryHash. Returns
 * the first seq that diverges. Read-only, RLS-scoped — a break is a finding,
 * never auto-repaired (Spec 5 turns it into an alert).
 *
 * Each row is recomputed under the canonical form it was written with
 * (`hash_version`, see ./canonical.ts): v1 rows — everything written before
 * #170 — under the original nine-field form, v2 rows under the form that also
 * covers summary, branch, actor type and fingerprint. The version is not a
 * way out of that coverage:
 *   - a version this code does not know is a break, not a skip;
 *   - relabelling a v2 row as v1 fails on its own — `entry_hash` was computed
 *     over the v2 bytes (which include the version) and cannot equal the v1
 *     hash of the same row.
 *
 * A v1 row AFTER a v2 row is accepted when it verifies under v1, on purpose.
 * During a deploy the previous build keeps serving for a moment and writes v1
 * rows behind the new build's v2 ones; refusing that order would report an
 * honest chain as broken for good. It costs nothing: such a row is linked into
 * the chain by `prev_hash` like any other, and changing an existing row's
 * version still means changing its hash.
 *
 * Scope/limitations:
 * - The four columns v2 added are NOT covered on rows written before the
 *   cut-over; those rows are verified exactly as they always were. History is
 *   deliberately not re-hashed — see ./canonical.ts.
 * - Like any unkeyed chain held in the same database as its head, it detects
 *   edits IN PLACE. Whoever can disable the append-only trigger AND recompute
 *   every hash from the edited row to the tip (and the head) leaves a chain
 *   that verifies; closing that needs an anchor outside this database.
 * - Validates INTERNAL linkage only. It does NOT detect tail truncation
 *   (deletion of the most-recent rows) — there is no surviving later row whose
 *   prevHash would break. Catching that needs reconciliation against
 *   audit_chain_heads under snapshot isolation (to avoid false positives on
 *   concurrent appends); deferred to the Task 11 / Spec 5 status surface.
 * - Loads the whole chain into memory (O(chain length)); fine at this feature's
 *   per-tenant, periodic-job scale — very large tenants would later need
 *   cursor/checkpoint-based verification.
 */
export async function verifyChain(tenantId: string): Promise<ChainStatus> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).orderBy(asc(auditEvents.seq)));

  let prevHash = ZERO_HASH;
  for (const row of rows) {
    if (row.prevHash !== prevHash) return { ok: false, brokenSeq: row.seq };
    const recomputed = hashForVersion(row.hashVersion, {
      prevHash, seq: row.seq, tenantId, branchId: row.branchId,
      actorUserId: row.actorUserId, actorType: row.actorType,
      action: row.action, entityType: row.entityType, entityId: row.entityId,
      summary: row.summary, metadata: row.metadata, fingerprint: row.fingerprint,
      createdAt: row.createdAt.toISOString(),
    });
    if (recomputed === null || recomputed !== row.entryHash) return { ok: false, brokenSeq: row.seq };
    prevHash = row.entryHash;
  }
  return { ok: true, seq: rows.length === 0 ? 0 : rows[rows.length - 1].seq, headHash: prevHash };
}
