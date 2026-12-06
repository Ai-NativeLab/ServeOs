import { asc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents, auditChainHeads } from "./schema";
import { hashForVersion, ZERO_HASH } from "./canonical";

export type ChainStatus =
  | { ok: true; seq: number; headHash: string }
  | { ok: false; brokenSeq: number };

/**
 * Walks a tenant's chain in seq order, recomputing each entryHash from the
 * stored fields and checking prevHash == the previous row's entryHash, then
 * checks the last row against the stored chain head. Returns the first seq
 * that diverges. Read-only, RLS-scoped — a break is a finding, never
 * auto-repaired (Spec 5 turns it into an alert).
 *
 * Each row is recomputed under the canonical form it was written with
 * (`hash_version`, see ./canonical.ts): v1 rows — everything written before
 * #170 — under the original nine-field form, v2 rows under the form that also
 * covers summary, branch, actor type and fingerprint. The version is not a
 * way out of that coverage:
 *   - a version this code does not know is a break, not a skip;
 *   - relabelling a v2 row as v1 fails on its own — `entry_hash` was computed
 *     over the v2 bytes (which include the version) and cannot equal the v1
 *     hash of the same row;
 *   - VERSIONS NEVER GO DOWN along the chain. A row claiming an older form
 *     than a row before it is a break, even correctly linked and correctly
 *     hashed under that older form. Without this, a row could be rewritten,
 *     relabelled v1 and re-hashed — and the LAST row has no successor whose
 *     prev_hash would give that away.
 *
 * THE TAIL IS CHECKED AGAINST `audit_chain_heads`: the last row's seq and
 * entry_hash must equal the head's. That is what vouches for the last row, and
 * what detects the newest rows being deleted (the tail falls short of the
 * head; `brokenSeq` is the first seq missing), rows the head never recorded
 * (`brokenSeq` is the first seq past the head) and a re-hashed tail
 * (`brokenSeq` is the tail). Rows and head are read in one REPEATABLE READ
 * snapshot, so an append committing mid-verification is not mistaken for any
 * of those.
 *
 * DEPLOY NOTE, a consequence of the version rule: a build from BEFORE #170
 * that is still serving after the first v2 row is written would append a v1
 * row behind it, and this verifier reports that chain broken at that row. The
 * old build must be fully drained before, or as, the new one starts writing.
 *
 * Scope/limitations:
 * - The four columns v2 added are NOT covered on rows written before the
 *   cut-over; those rows are verified exactly as they always were. History is
 *   deliberately not re-hashed — see ./canonical.ts.
 * - Like any unkeyed chain held in the same database as its head, it detects
 *   edits IN PLACE. Whoever can disable the append-only trigger AND recompute
 *   every hash from the edited row to the tip AND rewrite the head leaves a
 *   chain that verifies (the version rule only stops them shedding v2
 *   coverage on the way); closing that needs an anchor outside this database.
 * - Loads the whole chain into memory (O(chain length)); fine at this feature's
 *   per-tenant, periodic-job scale — very large tenants would later need
 *   cursor/checkpoint-based verification.
 */
export async function verifyChain(tenantId: string): Promise<ChainStatus> {
  // ONE snapshot for both reads (REPEATABLE READ, read-only). Under the default
  // READ COMMITTED each statement sees its own, and an append committing
  // between the two would leave the tail a row behind its head: an honest
  // chain reported as truncated.
  const { rows, head } = await withTenant(tenantId, async (tx) => ({
    rows: await tx.select().from(auditEvents).orderBy(asc(auditEvents.seq)),
    head: (await tx.select().from(auditChainHeads).where(eq(auditChainHeads.tenantId, tenantId)).limit(1))[0],
  }), { isolationLevel: "repeatable read", accessMode: "read only" });

  let prevHash = ZERO_HASH;
  let highestVersion = 0;
  for (const row of rows) {
    if (row.prevHash !== prevHash) return { ok: false, brokenSeq: row.seq };
    // Versions never go down along the chain.
    if (row.hashVersion < highestVersion) return { ok: false, brokenSeq: row.seq };
    highestVersion = row.hashVersion;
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

  // The tail against the stored head: same sequence number, same hash.
  const tailSeq = rows.length === 0 ? 0 : rows[rows.length - 1].seq;
  const headSeq = head?.seq ?? 0;
  if (tailSeq < headSeq) return { ok: false, brokenSeq: tailSeq + 1 }; // the newest rows are gone
  if (tailSeq > headSeq) return { ok: false, brokenSeq: headSeq + 1 }; // rows the head never recorded
  if (head && head.headHash !== prevHash) return { ok: false, brokenSeq: tailSeq };
  return { ok: true, seq: tailSeq, headHash: prevHash };
}
