import { sql, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { auditEvents, auditChainHeads } from "./schema";
import { entryHashV2, wellFormedV2, CURRENT_HASH_VERSION, ZERO_HASH, type AuditActorType } from "./canonical";

export type AuditFingerprint = {
  deviceId: string | null;
  deviceTokenHash: string | null;
  appVersion: string | null;
  ip: string | null;
  userAgent: string | null;
};

export type AuditContext = {
  tenantId: string;
  branchId?: string | null;
  actorUserId?: string | null;
  fingerprint: AuditFingerprint;
};

/** The optional `audit?` param every mutating service accepts (Tasks 6-9). */
export type AuditActorInput = {
  actorUserId?: string | null;
  actorType?: AuditActorType;
  fingerprint: AuditFingerprint;
  roleKey?: string | null;
};

export type AuditEventInput = {
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  metadata?: Record<string, unknown>;
  actorType?: AuditActorType;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Appends one row to the tenant's chain, ON THE CALLER'S TRANSACTION. Must be
 * called inside a withTenant(tenantId, tx => …) block: the advisory lock and
 * the head read/advance rely on app.tenant_id being set (RLS) and on the outer
 * commit for durability. Never opens its own transaction — the audit row is
 * atomic with the mutation it records. Safe to call more than once per tx (each
 * call sees the prior insert and advances the head again).
 */
export async function recordAuditEvent(ctx: AuditContext, event: AuditEventInput, tx: Tx): Promise<void> {
  // 1. Serialize the read-then-advance window per tenant — same lock, same key
  //    as placeOrder's order-number step. Re-acquiring a lock the transaction
  //    already holds is a no-op, so this is safe even when placeOrder is the caller.
  // Intentionally the SAME per-tenant key placeOrder uses — one lock order avoids deadlock; correctness rests on the unique (tenant, seq) index + RLS, not this lock.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${ctx.tenantId})::bigint)`);

  // 2. Read the head (genesis if absent).
  const [head] = await tx.select().from(auditChainHeads).where(eq(auditChainHeads.tenantId, ctx.tenantId)).limit(1);
  const prevSeq = head?.seq ?? 0;
  const prevHash = head?.headHash ?? ZERO_HASH;
  const seq = prevSeq + 1;

  // 3. Capture the DB clock inside the tx so the stored createdAt IS the hashed
  //    createdAt (millisecond precision both ways).
  // now() is transaction_timestamp() — identical for every append in one tx; rows are ordered by seq, never by createdAt.
  const nowRes = await tx.execute<{ now: Date }>(sql`SELECT now() AS now`);
  const createdAt = new Date(nowRes.rows[0].now);

  const actorUserId = ctx.actorUserId ?? null;
  const metadata = event.metadata ?? {};
  // Resolved ONCE, here: the values hashed below must be the values stored.
  const branchId = ctx.branchId ?? null;
  const actorType = event.actorType ?? (actorUserId ? "user" : "system");

  // 4. Hash under the current canonical form (v2, #170): every column that
  //    says what happened, where, by whom and from where — including summary,
  //    branch, actor type and fingerprint, which v1 left outside.
  //    `wellFormedV2` first: Postgres cannot store an unpaired surrogate, so the
  //    text is made well-formed ONCE here and that same value is both hashed
  //    and stored. Hashing the raw string would leave a row whose stored bytes
  //    differ from the hashed ones — a chain broken by an honest write.
  const row = wellFormedV2({
    prevHash, seq, tenantId: ctx.tenantId, branchId, actorUserId, actorType,
    action: event.action, entityType: event.entityType, entityId: event.entityId,
    summary: event.summary, metadata, fingerprint: ctx.fingerprint,
    createdAt: createdAt.toISOString(),
  });
  const hash = entryHashV2(row);

  // 5. Insert the row, stating the form it was hashed with.
  await tx.insert(auditEvents).values({
    tenantId: ctx.tenantId,
    branchId,
    actorUserId,
    actorType,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    summary: row.summary,
    metadata: row.metadata,
    fingerprint: row.fingerprint,
    seq, prevHash, entryHash: hash, hashVersion: CURRENT_HASH_VERSION, createdAt,
  });

  // 6. Advance the head (create on genesis, update thereafter).
  await tx.insert(auditChainHeads)
    .values({ tenantId: ctx.tenantId, seq, headHash: hash, updatedAt: createdAt })
    .onConflictDoUpdate({
      target: auditChainHeads.tenantId,
      set: { seq, headHash: hash, updatedAt: createdAt },
    });
}
