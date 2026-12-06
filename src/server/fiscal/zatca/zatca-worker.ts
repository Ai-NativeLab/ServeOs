import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent, type AuditContext } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { FiscalDocumentError, redactedErrorSummary } from "../errors";
import { notifyFiscalFailure } from "../effects";
import type { EtaDocType } from "../schema";
import type { FiscalProvider, FiscalSubmitResult } from "../provider";
import { zatcaSubmissions, type ZatcaDocumentKind } from "./schema";
import { ZatcaConfigError, ZatcaTransportError } from "./errors";
import { ZatcaFiscalProvider, type ZatcaConfig } from "./provider";
import { resolveZatcaConfig } from "./config";
import { isZatcaEnabled } from "./zatca-enqueue";
import { finalizeZatcaSubmission, reconcileMissingZatcaInvoices } from "./zatca-finalize";
import { decodeQr } from "./qr";

/**
 * The ZATCA store-and-forward worker: signs anything still unsigned, then
 * reports simplified documents (and clears standard ones) with ZATCA.
 *
 * WHY THIS IS NOT A PLAIN RETRY LOOP (PRD-003 Appendix B.6; Technical
 * Guidelines §7). What a failure means decides what happens to the document:
 *
 *   ZATCA did not answer (network, 5xx, 429)
 *       -> the SAME bytes again later. Never abandoned: a signed document holds
 *          a counter and a link in the chain, and one that never reaches ZATCA
 *          is a gap ZATCA "may" penalise. Backoff is capped, not exhausted.
 *   ZATCA refused the document (400)
 *       -> `rejected`, terminal, never re-sent. Its counter and hash stay in
 *          the chain. The fix is a NEW document (`enqueueCorrectedZatcaDocument`).
 *   ZATCA refused US (401/403), or the unit cannot sign
 *       -> `failed`, owner alerted. The document is intact; the setup is not.
 *   The sale cannot be turned into a document at all
 *       -> `failed` BEFORE signing, so no counter is spent on it.
 *
 * `409` on reporting and `208` on clearance mean ZATCA already holds the
 * document — the provider reports those as accepted, which is what makes
 * re-sending after a lost response safe.
 */

export const ZATCA_AUDIT_ACTIONS = {
  reported: "zatca.submission.reported",
  cleared: "zatca.submission.cleared",
  rejected: "zatca.submission.rejected",
  failed: "zatca.submission.failed",
} as const;

const CLAIM_LEASE_MS = 5 * 60 * 1000;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_CEILING_MS = 30 * 60 * 1000;
const DEFERRED_RETRY_MS = 60 * 1000;
/** Simplified documents must be reported "within 24 hours" (Technical
 *  Guidelines §4.3.1). The owner is told at 20 so there is time to act. */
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
};

export type ZatcaDrainResult = {
  processed: number;
  accepted: number;
  rejected: number;
  failed: number;
  retrying: number;
  deferred: number;
  reconciled: number;
};

type ClaimedRow = {
  id: string;
  kind: ZatcaDocumentKind;
  attempts: number;
  createdAt: string;
  lateNotifiedAt: string | null;
  leaseUntil: string;
};

type RowOutcome = "accepted" | "rejected" | "failed" | "retrying" | "deferred";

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
  const limit = opts.limit ?? 20;
  const result: ZatcaDrainResult = { processed: 0, accepted: 0, rejected: 0, failed: 0, retrying: 0, deferred: 0, reconciled: 0 };

  const saudiTenants = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.country, "SA")).orderBy(tenants.id);
  for (const tenant of saudiTenants) {
    if (!(await isZatcaEnabled(tenant.id))) continue;
    if (opts.reconcile !== false) {
      const swept = await reconcileMissingZatcaInvoices(
        { tenantId: tenant.id },
        { limit, ...(opts.reconcileAfterMs !== undefined ? { olderThanMs: opts.reconcileAfterMs } : {}) },
      );
      result.reconciled += swept.enqueued;
    }
    for (const row of await claimZatcaRows(tenant.id, limit, now)) {
      await noteZatcaLate(tenant.id, row, now);
      const outcome = await processZatcaRow(tenant.id, row, provider, now);
      result.processed++;
      result[outcome]++;
    }
  }
  return result;
}

/**
 * Leases due `pending` rows, oldest first — so an invoice is normally signed
 * before the credit note that references it. The lease is the row's own
 * `next_attempt_at` pushed into the future; every later write is conditional on
 * that exact value (`heldBy`), so a second drain that picks the row up after
 * the lease expires cannot have its result overwritten by the first.
 */
async function claimZatcaRows(tenantId: string, limit: number, now: () => Date): Promise<ClaimedRow[]> {
  const at = now();
  const leaseUntil = new Date(at.getTime() + CLAIM_LEASE_MS);
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<ClaimedRow>(sql`
      UPDATE zatca_submissions
         SET next_attempt_at = ${leaseUntil.toISOString()}::timestamptz
       WHERE id IN (
         SELECT id FROM zatca_submissions
          WHERE status = 'pending' AND next_attempt_at <= ${at.toISOString()}::timestamptz
          ORDER BY created_at, id
          FOR UPDATE SKIP LOCKED
          LIMIT ${limit}
       )
      RETURNING id, kind, attempts, created_at AS "createdAt", late_notified_at AS "lateNotifiedAt",
                next_attempt_at::text AS "leaseUntil"
    `);
    return [...rows].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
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
  tenantId: string, row: ClaimedRow, provider: FiscalProvider<ZatcaConfig>, now: () => Date,
): Promise<RowOutcome> {
  let signed = false;
  try {
    const finalized = await finalizeZatcaSubmission(tenantId, row.id, { now });
    if (finalized.status === "deferred") return deferZatcaRow(tenantId, row, now);
    signed = true;
    const cfg = await resolveZatcaConfig(tenantId, finalized.egsUnitId);
    if (cfg === null) return deferZatcaRow(tenantId, row, now);

    const [stored] = await withTenant(tenantId, (tx) => tx.select({
      uuid: zatcaSubmissions.uuid, signedXml: zatcaSubmissions.signedXml,
      invoiceHash: zatcaSubmissions.invoiceHash, qrPayload: zatcaSubmissions.qrPayload,
    }).from(zatcaSubmissions).where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, row.id))).limit(1));
    if (!stored?.uuid || !stored.signedXml || !stored.invoiceHash) {
      throw new Error(`fiscal: ZATCA submission ${row.id} is not signed after finalization`);
    }
    const result = await provider.submit({
      docType: DOC_TYPE[row.kind],
      wire: { xml: stored.signedXml, invoiceHash: stored.invoiceHash },
      uuid: stored.uuid,
      qrUrl: stored.qrPayload,
    }, cfg);
    if (result.status === "accepted") return settleZatcaAccepted(tenantId, row, result, now);
    if (result.status === "rejected") return settleZatcaRejected(tenantId, row, result, now);
    return deferZatcaRow(tenantId, row, now);
  } catch (err) {
    if (err instanceof FiscalDocumentError) {
      return failZatcaRow(tenantId, row, `${err.code}: ${err.message}`, now,
        "This sale cannot be turned into a valid ZATCA invoice until its data is corrected.");
    }
    if (err instanceof ZatcaConfigError) {
      return failZatcaRow(tenantId, row, `${err.code}: ${err.message}`, now,
        signed
          ? "The invoice is issued but could not be sent to ZATCA because the ZATCA setup needs attention."
          : "The invoice could not be issued because the ZATCA setup is incomplete.");
    }
    return retryZatcaRow(tenantId, row, err, now);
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
      status, hasWarnings, responseJson: result.responseJson, lastError: null,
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
      status: "rejected", responseJson: result.responseJson, lastError: `rejected: ${detail}`,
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
    await notifyFiscalFailure({ tenantId }, {
      title: "ZATCA rejected a tax document",
      body: `The ${row.kind.replace(/_/g, " ")} for this sale was rejected by ZATCA: ${detail}. The sale itself stands. ` +
        "Correct the cause, then issue a corrected document — the rejected one keeps its number and cannot be re-sent.",
      entityType: "zatca_submission",
      entityId: row.id,
      targets: [{ role: "owner" }],
      channels: ["in_app"],
    }, tx);
    return "rejected" as const;
  });
}

/** Permanent: needs a person. Applies to signed and unsigned rows alike — a
 *  signed row keeps its counter, hash and XML untouched for a later resend. */
async function failZatcaRow(
  tenantId: string, row: ClaimedRow, lastError: string, now: () => Date, guidance: string,
): Promise<RowOutcome> {
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions)
      .set({ status: "failed", lastError: lastError.slice(0, 1000), attempts: row.attempts + 1, nextAttemptAt: now() })
      .where(heldBy(tenantId, row)).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "deferred" as const;
    await recordAuditEvent(systemActor(tenantId), {
      action: ZATCA_AUDIT_ACTIONS.failed,
      entityType: "zatca_submission",
      entityId: row.id,
      summary: `ZATCA ${row.kind.replace(/_/g, " ")} failed and needs attention`,
      metadata: { kind: row.kind, lastError: lastError.slice(0, 1000) },
      actorType: "system",
    }, tx);
    await notifyFiscalFailure({ tenantId }, {
      title: "A ZATCA tax document needs attention",
      body: `${guidance} Last error: ${lastError.slice(0, 600)}`,
      entityType: "zatca_submission",
      entityId: row.id,
      targets: [{ role: "owner" }],
      channels: ["in_app"],
    }, tx);
    return "failed" as const;
  });
}

/** Transient: the same document again, later. Capped backoff, no attempt limit. */
async function retryZatcaRow(tenantId: string, row: ClaimedRow, err: unknown, now: () => Date): Promise<RowOutcome> {
  const attempts = row.attempts + 1;
  const floorMs = err instanceof ZatcaTransportError && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 0;
  const backoffMs = Math.max(Math.min(2 ** Math.min(attempts, 16) * BACKOFF_BASE_MS, BACKOFF_CEILING_MS), floorMs);
  // A `ZatcaTransportError` message is composed in this module's own code (an
  // HTTP status, an error class name) and is safe to show the owner. Anything
  // else is third-party text that may quote query parameters: summarised only.
  const lastError = err instanceof ZatcaTransportError ? `${err.code}: ${err.message}` : redactedErrorSummary(err);
  await withTenant(tenantId, (tx) => tx.update(zatcaSubmissions)
    .set({ attempts, lastError, nextAttemptAt: new Date(now().getTime() + backoffMs) })
    .where(heldBy(tenantId, row)));
  return "retrying";
}

/** Not ready (its invoice is not signed yet, or the unit is not live): look
 *  again shortly without counting an attempt. */
async function deferZatcaRow(tenantId: string, row: ClaimedRow, now: () => Date): Promise<RowOutcome> {
  await withTenant(tenantId, (tx) => tx.update(zatcaSubmissions)
    .set({ nextAttemptAt: new Date(now().getTime() + DEFERRED_RETRY_MS) })
    .where(heldBy(tenantId, row)));
  return "deferred";
}

/**
 * Tells the owner — once — that a simplified document is close to or past the
 * 24-hour reporting window. Write-once by compare-and-set on `IS NULL`, so two
 * drains holding the same row cannot both notify.
 */
async function noteZatcaLate(tenantId: string, row: ClaimedRow, now: () => Date): Promise<void> {
  if (row.lateNotifiedAt) return;
  if (row.kind !== "simplified_invoice" && row.kind !== "simplified_credit_note") return;
  if (now().getTime() - new Date(row.createdAt).getTime() <= LATE_WARNING_AFTER_MS) return;
  try {
    await withTenant(tenantId, async (tx) => {
      const flagged = await tx.update(zatcaSubmissions).set({ lateNotifiedAt: now() })
        .where(and(eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, row.id), isNull(zatcaSubmissions.lateNotifiedAt)))
        .returning({ id: zatcaSubmissions.id });
      if (flagged.length === 0) return;
      await notifyFiscalFailure({ tenantId }, {
        title: "A tax invoice is close to ZATCA's 24-hour reporting deadline",
        body: "This simplified invoice has not reached ZATCA yet and must be reported within 24 hours of the sale. " +
          "ServeOS keeps trying; check the ZATCA connection and the unit's certificate.",
        entityType: "zatca_submission",
        entityId: row.id,
        targets: [{ role: "owner" }],
        channels: ["in_app"],
      }, tx);
    });
  } catch (err) {
    console.error(`[fiscal] ZATCA late-window notify failed for submission ${row.id}`, err);
  }
}
