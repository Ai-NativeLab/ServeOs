import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent, type AuditContext } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { EtaDocType } from "../schema";
import type { FiscalProvider, FiscalSubmitResult } from "../provider";
import { zatcaSubmissions, type ZatcaDocumentKind } from "./schema";
import { ZatcaFiscalProvider, type ZatcaConfig } from "./provider";
import { resolveZatcaConfig } from "./config";
import { isZatcaEnabled } from "./zatca-enqueue";
import { finalizeZatcaSubmission, reconcileMissingZatcaInvoices } from "./zatca-finalize";
import {
  ZATCA_AUDIT_ACTIONS, blockZatcaRow, deferZatcaRow, releaseZatcaRow, settleZatcaProblem,
  type ProblemOutcome, type SubmissionRef,
} from "./zatca-outcomes";
import { notifyZatcaOnce } from "./alerts";
import { decodeQr } from "./qr";

/**
 * The ZATCA store-and-forward worker: signs anything still unsigned, then
 * reports simplified documents (and clears standard ones) with ZATCA.
 *
 * What a failure means, and what then happens to the document, is decided in
 * `./zatca-outcomes` — read that first. In one line each: a transport failure
 * retries the same bytes; a setup problem makes the row WAIT and recover by
 * itself; unusable sale data FAILS the (unsigned) row for a person to fix; a
 * ZATCA rejection is terminal and answered by a new document.
 *
 * `409` on reporting and `208` on clearance mean ZATCA already holds the
 * document — the provider reports those as accepted, which is what makes
 * re-sending after a lost response safe.
 *
 * ITS OWN TIME BUDGET. This drain runs on its own route and schedule
 * (`/api/fiscal/zatca-worker`), never behind ETA's. `budgetMs` is checked before
 * every tenant, every row, and immediately before every call to ZATCA; rows it
 * leased but did not reach are handed straight back.
 */

export { ZATCA_AUDIT_ACTIONS } from "./zatca-outcomes";

const CLAIM_LEASE_MS = 5 * 60 * 1000;
/** Stop starting work this long before the function's own limit: one ZATCA
 *  call (30 s timeout) plus the writes that record its answer. */
export const ZATCA_DRAIN_BUDGET_MS = 240_000;
/** Simplified documents must be reported "within 24 hours" (Technical
 *  Guidelines §4.3.1) of being ISSUED. The owner is told at 20, so there is
 *  time to act. */
const LATE_WARNING_AFTER_MS = 20 * 60 * 60 * 1000;

export type ZatcaDrainOptions = {
  /** Defaults to the real provider; tests pass one built on a fake transport. */
  provider?: FiscalProvider<ZatcaConfig>;
  limit?: number;
  now?: () => Date;
  /** Sweep for paid sales with no document before draining. Default true. */
  reconcile?: boolean;
  /** How old a sale must be before the sweep considers its enqueue lost. */
  reconcileAfterMs?: number;
  /** Wall-clock allowance for the whole pass. */
  budgetMs?: number;
  /** Monotonic clock for the budget; injectable for tests. */
  clockMs?: () => number;
};

export type ZatcaDrainResult = {
  processed: number;
  accepted: number;
  rejected: number;
  /** Unsigned rows whose sale data cannot become a document; a person is needed. */
  failed: number;
  /** Transport failures: same document, later. */
  retrying: number;
  /** Errors nobody classified: retried, and surfaced after a few attempts. */
  unexpected: number;
  /** Waiting on the tenant's setup; recover by themselves. */
  blocked: number;
  /** Credit notes waiting (boundedly) for their invoice. */
  deferred: number;
  reconciled: number;
  /** Leased but handed back because the time budget ran out. */
  released: number;
  /** Tenants not reached before the budget ran out. */
  unvisitedTenants: number;
};

type ClaimedRow = SubmissionRef & {
  issuedAt: string | Date | null;
  lateNotifiedAt: string | Date | null;
  leaseUntil: string;
};

type RowOutcome = "accepted" | "rejected" | "released" | Exclude<ProblemOutcome, "lost">;

/** The shared contract's name for each ZATCA kind — what tells the provider
 *  whether to report (receipt family) or clear (invoice family). */
const DOC_TYPE: Readonly<Record<ZatcaDocumentKind, EtaDocType>> = {
  simplified_invoice: "e_receipt",
  simplified_credit_note: "return_receipt",
  standard_invoice: "e_invoice",
  standard_credit_note: "credit_note",
};

const systemActor = (tenantId: string): AuditContext => ({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() });

export async function drainZatcaSubmissions(opts: ZatcaDrainOptions = {}): Promise<ZatcaDrainResult> {
  const provider = opts.provider ?? new ZatcaFiscalProvider();
  const now = opts.now ?? (() => new Date());
  const clockMs = opts.clockMs ?? (() => Date.now());
  const limit = opts.limit ?? 20;
  const deadline = clockMs() + (opts.budgetMs ?? ZATCA_DRAIN_BUDGET_MS);
  const outOfTime = () => clockMs() >= deadline;
  const result: ZatcaDrainResult = {
    processed: 0, accepted: 0, rejected: 0, failed: 0, retrying: 0, unexpected: 0, blocked: 0, deferred: 0, reconciled: 0,
    released: 0, unvisitedTenants: 0,
  };

  const saudiTenants = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.country, "SA")).orderBy(tenants.id);
  for (const [index, tenant] of saudiTenants.entries()) {
    if (outOfTime()) {
      result.unvisitedTenants = saudiTenants.length - index;
      break;
    }
    if (!(await isZatcaEnabled(tenant.id))) continue;
    if (opts.reconcile !== false) {
      const swept = await reconcileMissingZatcaInvoices(
        { tenantId: tenant.id },
        { limit, now, ...(opts.reconcileAfterMs !== undefined ? { olderThanMs: opts.reconcileAfterMs } : {}) },
      );
      result.reconciled += swept.enqueued;
    }
    const claimed = await claimZatcaRows(tenant.id, limit, now);
    for (const [position, row] of claimed.entries()) {
      if (outOfTime()) {
        for (const unreached of claimed.slice(position)) await releaseZatcaRow(tenant.id, heldBy(tenant.id, unreached));
        result.released += claimed.length - position;
        break;
      }
      await noteZatcaLate(tenant.id, row, now);
      const outcome = await processZatcaRow(tenant.id, row, provider, now, outOfTime);
      if (outcome === "released") {
        result.released++;
        continue;
      }
      result.processed++;
      result[outcome]++;
    }
  }
  return result;
}

/**
 * Leases due `pending` rows.
 *
 * ORDERED BY HOW LONG THEY HAVE BEEN DUE, not by age. A row that is waiting on
 * something (a setup problem, its invoice) is pushed into the future each time
 * it is looked at, so it queues up behind work that can actually proceed — a
 * tenant's stuck rows can never fill the batch and starve its new ones. Ties
 * fall back to creation order, so an invoice is normally signed before the
 * credit note that references it.
 *
 * The lease is the row's own `next_attempt_at` pushed forward; every later
 * write is conditional on that exact value (`heldBy`), so a second drain that
 * picks the row up after the lease expires cannot have its result overwritten.
 */
async function claimZatcaRows(tenantId: string, limit: number, now: () => Date): Promise<ClaimedRow[]> {
  const at = now();
  const leaseUntil = new Date(at.getTime() + CLAIM_LEASE_MS);
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<ClaimedRow & { dueAt: string | Date; createdAt: string | Date }>(sql`
      WITH due AS (
        SELECT id, next_attempt_at AS due_at FROM zatca_submissions
         WHERE status = 'pending' AND next_attempt_at <= ${at.toISOString()}::timestamptz
         ORDER BY next_attempt_at, created_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT ${limit}
      )
      UPDATE zatca_submissions s
         SET next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
        FROM due
       WHERE s.id = due.id
      RETURNING s.id, s.kind, s.attempts, s.deferrals, s.issued_at AS "issuedAt",
                s.late_notified_at AS "lateNotifiedAt", s.next_attempt_at::text AS "leaseUntil",
                due.due_at AS "dueAt", s.created_at AS "createdAt"
    `);
    const time = (value: string | Date) => new Date(value).getTime();
    return [...rows].sort((a, b) => time(a.dueAt) - time(b.dueAt) || time(a.createdAt) - time(b.createdAt));
  });
}

function heldBy(tenantId: string, row: ClaimedRow): SQL {
  return and(
    eq(zatcaSubmissions.tenantId, tenantId),
    eq(zatcaSubmissions.id, row.id),
    eq(zatcaSubmissions.status, "pending"),
    sql`${zatcaSubmissions.nextAttemptAt} = ${row.leaseUntil}::timestamptz`,
  )!;
}

async function processZatcaRow(
  tenantId: string, row: ClaimedRow, provider: FiscalProvider<ZatcaConfig>, now: () => Date, outOfTime: () => boolean,
): Promise<RowOutcome> {
  const guard = heldBy(tenantId, row);
  const settled = (outcome: ProblemOutcome): RowOutcome => (outcome === "lost" ? "deferred" : outcome);
  try {
    const finalized = await finalizeZatcaSubmission(tenantId, row.id, { now });
    if (finalized.status === "deferred") return settled(await deferZatcaRow(tenantId, row, finalized.reason, now, guard));
    const cfg = await resolveZatcaConfig(tenantId, finalized.egsUnitId, now);
    if (cfg === null) {
      return settled(await blockZatcaRow(
        tenantId, row, "zatca-unit-not-active", "zatca-unit-not-active: the tenant or its EGS unit is not active", now, guard,
      ));
    }
    const [stored] = await withTenant(tenantId, (tx) => tx.select({
      uuid: zatcaSubmissions.uuid, signedXml: zatcaSubmissions.signedXml,
      invoiceHash: zatcaSubmissions.invoiceHash, qrPayload: zatcaSubmissions.qrPayload,
    }).from(zatcaSubmissions).where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, row.id))).limit(1));
    if (!stored?.uuid || !stored.signedXml || !stored.invoiceHash) {
      throw new Error(`fiscal: ZATCA submission ${row.id} is not signed after finalization`);
    }
    // The last check before the network: never START a call there is no time to record.
    if (outOfTime()) {
      await releaseZatcaRow(tenantId, guard);
      return "released";
    }
    const result = await provider.submit({
      docType: DOC_TYPE[row.kind],
      wire: { xml: stored.signedXml, invoiceHash: stored.invoiceHash },
      uuid: stored.uuid,
      qrUrl: stored.qrPayload,
    }, cfg);
    if (result.status === "accepted") return settleZatcaAccepted(tenantId, row, result, now);
    if (result.status === "rejected") return settleZatcaRejected(tenantId, row, result, now);
    throw new Error(`fiscal: unexpected ZATCA submit result ${result.status}`);
  } catch (err) {
    return settled(await settleZatcaProblem(tenantId, row, err, now, guard));
  }
}

function warningsOf(responseJson: Record<string, unknown>): unknown[] {
  const validation = responseJson.validationResults;
  const warnings = validation && typeof validation === "object" ? (validation as Record<string, unknown>).warningMessages : null;
  return Array.isArray(warnings) ? warnings : [];
}

/** The cleared XML and its QR, when ZATCA returned a stamped document. */
function clearedDocument(responseJson: Record<string, unknown>): { clearedXml: string; qrPayload?: string } | null {
  const encoded = responseJson.clearedInvoice;
  if (typeof encoded !== "string" || !encoded) return null;
  const clearedXml = Buffer.from(encoded, "base64").toString("utf8");
  const qr = /<cbc:ID>QR<\/cbc:ID>\s*<cac:Attachment>\s*<cbc:EmbeddedDocumentBinaryObject[^>]*>([^<]+)</.exec(clearedXml)?.[1]?.trim();
  try {
    if (qr) decodeQr(qr);
    return { clearedXml, ...(qr ? { qrPayload: qr } : {}) };
  } catch {
    return { clearedXml };
  }
}

async function settleZatcaAccepted(
  tenantId: string, row: ClaimedRow, result: FiscalSubmitResult, now: () => Date,
): Promise<RowOutcome> {
  const cleared = clearedDocument(result.responseJson);
  const status = cleared ? "cleared" as const : "reported" as const;
  const hasWarnings = warningsOf(result.responseJson).length > 0;
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions).set({
      status, hasWarnings, responseJson: result.responseJson, lastError: null, problemCode: null,
      submittedAt: now(), acceptedAt: now(), attempts: row.attempts + 1,
      ...(cleared ? { clearedXml: cleared.clearedXml } : {}),
      ...(cleared?.qrPayload ? { qrPayload: cleared.qrPayload } : {}),
    }).where(heldBy(tenantId, row)).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "deferred" as const;
    await recordAuditEvent(systemActor(tenantId), {
      action: ZATCA_AUDIT_ACTIONS[status],
      entityType: "zatca_submission",
      entityId: row.id,
      summary: `ZATCA ${row.kind.replace(/_/g, " ")} ${status}${hasWarnings ? " with warnings" : ""}`,
      metadata: { kind: row.kind, httpStatus: result.responseJson.httpStatus ?? null, hasWarnings },
      actorType: "system",
    }, tx);
    return "accepted" as const;
  });
}

/** ZATCA's own reasons, in ZATCA's words — its validation codes and messages. */
function describeZatcaRejection(responseJson: Record<string, unknown>): string {
  const validation = responseJson.validationResults;
  const errors = validation && typeof validation === "object"
    ? (validation as Record<string, unknown>).errorMessages
    : responseJson.errors;
  const lines = (Array.isArray(errors) ? errors : []).slice(0, 5).map((entry) => {
    const { code, message } = (entry ?? {}) as Record<string, unknown>;
    return [code, message].filter((part) => typeof part === "string").join(": ");
  }).filter(Boolean);
  return lines.length > 0 ? lines.join("; ").slice(0, 900) : "ZATCA refused the document (see the stored response)";
}

async function settleZatcaRejected(
  tenantId: string, row: ClaimedRow, result: FiscalSubmitResult, now: () => Date,
): Promise<RowOutcome> {
  const detail = describeZatcaRejection(result.responseJson);
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions).set({
      status: "rejected", responseJson: result.responseJson, lastError: `rejected: ${detail}`, problemCode: "zatca-rejected",
      submittedAt: now(), attempts: row.attempts + 1, nextAttemptAt: now(),
    }).where(heldBy(tenantId, row)).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "deferred" as const;
    await recordAuditEvent(systemActor(tenantId), {
      action: ZATCA_AUDIT_ACTIONS.rejected,
      entityType: "zatca_submission",
      entityId: row.id,
      summary: `ZATCA ${row.kind.replace(/_/g, " ")} rejected`,
      metadata: { kind: row.kind, detail },
      actorType: "system",
    }, tx);
    await notifyZatcaOnce(tx, tenantId, "zatca-rejected", now(), { submissionId: row.id });
    return "rejected" as const;
  });
}

/**
 * Flags a simplified document that is close to or past the 24-hour reporting
 * window, counted FROM THE MOMENT IT WAS ISSUED — the same instant its
 * IssueDate/IssueTime states. An unsigned row has no window yet: nothing has
 * been issued. The flag is write-once per row; the owner alert is once per day
 * for the whole tenant, however many documents are late.
 */
async function noteZatcaLate(tenantId: string, row: ClaimedRow, now: () => Date): Promise<void> {
  if (row.lateNotifiedAt || !row.issuedAt) return;
  if (row.kind !== "simplified_invoice" && row.kind !== "simplified_credit_note") return;
  if (now().getTime() - new Date(row.issuedAt).getTime() <= LATE_WARNING_AFTER_MS) return;
  try {
    await withTenant(tenantId, async (tx) => {
      const flagged = await tx.update(zatcaSubmissions).set({ lateNotifiedAt: now() })
        .where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, row.id), isNull(zatcaSubmissions.lateNotifiedAt)))
        .returning({ id: zatcaSubmissions.id });
      if (flagged.length === 0) return;
      await notifyZatcaOnce(tx, tenantId, "zatca-late", now(), { submissionId: row.id });
    });
  } catch (err) {
    console.error(`[fiscal] ZATCA late-window notify failed for submission ${row.id}`, err);
  }
}
