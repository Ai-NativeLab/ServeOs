import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { zatcaSubmissions, zatcaTenantConfig, ZATCA_DUE_IMMEDIATELY } from "./schema";

/**
 * Whether a tenant issues ZATCA documents: country SA AND a tax registration
 * that is `active`. The Saudi counterpart of `isFiscalEnabled` (`../enqueue`),
 * which stays Egypt-only — several UI gates read that function as "ETA is
 * live", so widening it would switch ETA surfaces on for Saudi tenants.
 *
 * Reads `tenants` through the global `db` (a control table, as
 * `isFiscalEnabled` does). CALL IT BEFORE OPENING A TRANSACTION, never inside
 * one: it takes a second pool connection, which is the pool-deadlock shape
 * `issueRefund` documents.
 */
export async function isZatcaEnabled(tenantId: string): Promise<boolean> {
  const [tenant] = await db.select({ country: tenants.country }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (tenant?.country !== "SA") return false;
  const [config] = await withTenant(tenantId, (tx) =>
    tx.select({ activationStatus: zatcaTenantConfig.activationStatus })
      .from(zatcaTenantConfig).where(eq(zatcaTenantConfig.tenantId, tenantId)).limit(1));
  return config?.activationStatus === "active";
}

export const ZATCA_CORRECTION_REQUESTED = "zatca.submission.correction_requested";

export type ZatcaEnqueueInput =
  | { kind: "simplified_invoice" | "standard_invoice"; orderId: string }
  | { kind: "simplified_credit_note" | "standard_credit_note"; refundId: string };

const ORDER_ORIGINAL = sql`${zatcaSubmissions.orderId} is not null and ${zatcaSubmissions.supersedesId} is null`;
const REFUND_ORIGINAL = sql`${zatcaSubmissions.refundId} is not null and ${zatcaSubmissions.supersedesId} is null`;
const ORDER_LIVE = sql`${zatcaSubmissions.orderId} is not null and ${zatcaSubmissions.status} <> 'rejected'`;
const REFUND_LIVE = sql`${zatcaSubmissions.refundId} is not null and ${zatcaSubmissions.status} <> 'rejected'`;

/**
 * Queues the ORIGINAL document for a sale or a refund. Idempotent: a second
 * call for the same sale/refund is a no-op (the `*_original` partial index).
 *
 * The row is unsigned — no UUID, counter or hash. Those are assigned together
 * by `finalizeZatcaSubmission`, so queueing can never consume a counter.
 *
 * Pass `tx` to make the queue entry atomic with the caller's own write (a
 * refund and the credit note it owes commit or roll back together).
 */
export async function enqueueZatcaDocument(ctx: { tenantId: string }, input: ZatcaEnqueueInput, tx?: Tx): Promise<void> {
  const run = (tx: Tx) =>
    "orderId" in input
      ? tx.insert(zatcaSubmissions).values({ tenantId: ctx.tenantId, kind: input.kind, orderId: input.orderId })
          .onConflictDoNothing({
            target: [zatcaSubmissions.tenantId, zatcaSubmissions.kind, zatcaSubmissions.orderId], where: ORDER_ORIGINAL,
          })
      : tx.insert(zatcaSubmissions).values({ tenantId: ctx.tenantId, kind: input.kind, refundId: input.refundId })
          .onConflictDoNothing({
            target: [zatcaSubmissions.tenantId, zatcaSubmissions.kind, zatcaSubmissions.refundId], where: REFUND_ORIGINAL,
          });
  if (tx) {
    await run(tx);
    return;
  }
  await withTenant(ctx.tenantId, run);
}

/**
 * Queues the document that corrects a REJECTED one — a new row, never a retry.
 *
 * ZATCA keeps the rejected document's hash and counter: "Rejected document's
 * hash and counter value should not be changed or updated… Invoice counter
 * value should not be re-used" (Technical Guidelines §7). So the correction is a
 * separate document with its own UUID, counter and hash, chained to whatever is
 * the head of the sequence when it is signed. The rejected row is left exactly
 * as it is.
 *
 * Returns the new row's id, or `null` when a live (non-rejected) document
 * already exists for that sale/refund — a double click must not issue two.
 */
export async function enqueueCorrectedZatcaDocument(
  ctx: { tenantId: string }, rejectedSubmissionId: string,
  audit: { actorUserId?: string | null; fingerprint?: AuditFingerprint } = {},
): Promise<string | null> {
  return withTenant(ctx.tenantId, async (tx) => {
    const [rejected] = await tx.select().from(zatcaSubmissions)
      .where(and(eq(zatcaSubmissions.tenantId, ctx.tenantId), eq(zatcaSubmissions.id, rejectedSubmissionId))).limit(1);
    if (!rejected) throw new Error(`fiscal: zatca_submissions row ${rejectedSubmissionId} not found for tenant ${ctx.tenantId}`);
    if (rejected.status !== "rejected") {
      throw new Error(
        `fiscal: ZATCA submission ${rejectedSubmissionId} is ${rejected.status}, not rejected — only a document ZATCA ` +
          "refused can be superseded by a corrected one",
      );
    }
    const values = {
      tenantId: ctx.tenantId, kind: rejected.kind, orderId: rejected.orderId, refundId: rejected.refundId,
      supersedesId: rejected.id, buyerJson: rejected.buyerJson,
    };
    const inserted = rejected.orderId
      ? await tx.insert(zatcaSubmissions).values(values).onConflictDoNothing({
          target: [zatcaSubmissions.tenantId, zatcaSubmissions.kind, zatcaSubmissions.orderId], where: ORDER_LIVE,
        }).returning({ id: zatcaSubmissions.id })
      : await tx.insert(zatcaSubmissions).values(values).onConflictDoNothing({
          target: [zatcaSubmissions.tenantId, zatcaSubmissions.kind, zatcaSubmissions.refundId], where: REFUND_LIVE,
        }).returning({ id: zatcaSubmissions.id });
    const correctedId = inserted[0]?.id ?? null;
    if (correctedId) {
      // A person decided to issue a replacement tax document: that decision is
      // audited here, with who made it. The document's own issue and its fate
      // at ZATCA are audited where they happen (finalize, worker).
      await recordAuditEvent(
        { tenantId: ctx.tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint ?? emptyFingerprint() },
        {
          action: ZATCA_CORRECTION_REQUESTED,
          entityType: "zatca_submission",
          entityId: correctedId,
          summary: `Corrected ZATCA ${rejected.kind.replace(/_/g, " ")} requested for rejected document ${rejected.invoiceNumber ?? rejected.id}`,
          metadata: { kind: rejected.kind, supersedes: rejected.id, rejectedUuid: rejected.uuid, rejectedIcv: rejected.icv },
          ...(audit.actorUserId ? {} : { actorType: "system" as const }),
        },
        tx,
      );
    }
    return correctedId;
  });
}

export const ZATCA_SUBMISSION_REQUEUED = "zatca.submission.requeued";

/**
 * The owner's "try again": puts a `failed` document, or one that is waiting on
 * a problem, back at the front of the queue.
 *
 * NOTHING ABOUT THE DOCUMENT CHANGES. A signed row keeps its UUID, counter,
 * hash and XML — the same bytes are sent. An unsigned row is simply signed on
 * the next pass, if whatever stopped it has been fixed. A `rejected` document
 * is not re-queued by this (ZATCA has refused those bytes for good): its remedy
 * is `enqueueCorrectedZatcaDocument`.
 *
 * Returns whether a row was re-queued.
 */
export async function requeueZatcaSubmission(
  ctx: { tenantId: string }, submissionId: string,
  audit: { actorUserId?: string | null; fingerprint?: AuditFingerprint } = {},
): Promise<boolean> {
  return withTenant(ctx.tenantId, async (tx) => {
    const requeued = await tx.update(zatcaSubmissions)
      .set({ status: "pending", problemCode: null, deferrals: 0, nextAttemptAt: ZATCA_DUE_IMMEDIATELY })
      .where(and(
        eq(zatcaSubmissions.tenantId, ctx.tenantId), eq(zatcaSubmissions.id, submissionId),
        sql`(${zatcaSubmissions.status} = 'failed' or (${zatcaSubmissions.status} = 'pending' and ${zatcaSubmissions.problemCode} is not null))`,
      ))
      .returning({ id: zatcaSubmissions.id, kind: zatcaSubmissions.kind, invoiceNumber: zatcaSubmissions.invoiceNumber });
    if (requeued.length === 0) return false;
    await recordAuditEvent(
      { tenantId: ctx.tenantId, actorUserId: audit.actorUserId ?? null, fingerprint: audit.fingerprint ?? emptyFingerprint() },
      {
        action: ZATCA_SUBMISSION_REQUEUED,
        entityType: "zatca_submission",
        entityId: submissionId,
        summary: `ZATCA ${requeued[0].kind.replace(/_/g, " ")} ${requeued[0].invoiceNumber ?? ""} re-queued`.replace(/\s+/g, " "),
        metadata: { kind: requeued[0].kind },
        ...(audit.actorUserId ? {} : { actorType: "system" as const }),
      },
      tx,
    );
    return true;
  });
}

/**
 * Wakes every document that is WAITING on the tenant's setup, so it is looked
 * at on the very next pass instead of at its scheduled recheck. Called when the
 * setup changes for the better — a unit finishing onboarding or renewal, a
 * setting being decided. Waiting rows would recover on their own within the
 * recheck interval; this only makes it prompt. `failed` rows are not touched:
 * they need a person's decision, one at a time.
 */
export async function wakeWaitingZatcaSubmissions(ctx: { tenantId: string }, tx?: Tx): Promise<number> {
  const run = async (tx: Tx) => (await tx.update(zatcaSubmissions)
    .set({ nextAttemptAt: ZATCA_DUE_IMMEDIATELY })
    .where(and(
      eq(zatcaSubmissions.tenantId, ctx.tenantId), eq(zatcaSubmissions.status, "pending"),
      sql`${zatcaSubmissions.problemCode} is not null`,
    ))
    .returning({ id: zatcaSubmissions.id })).length;
  return tx ? run(tx) : withTenant(ctx.tenantId, run);
}

/**
 * Whether a sale was issued a ZATCA invoice — i.e. whether refunding it owes a
 * credit note. A sale rung before the tenant was onboarded has none, and a
 * credit note needs an invoice to reference (BR-KSA-56), so its refund queues
 * nothing.
 *
 * Takes the caller's `tx`: it is read inside the refund's own transaction.
 */
export async function saleHasZatcaInvoice(tx: Tx, tenantId: string, orderId: string): Promise<boolean> {
  const [row] = await tx.select({ id: zatcaSubmissions.id }).from(zatcaSubmissions)
    .where(and(
      eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.kind, "simplified_invoice"),
      eq(zatcaSubmissions.orderId, orderId),
    )).limit(1);
  return Boolean(row);
}
