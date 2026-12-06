import { and, eq, isNull, type SQL } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditContext } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { FiscalDocumentError, redactedErrorSummary } from "../errors";
import { zatcaSubmissions, ZATCA_DUE_IMMEDIATELY, type ZatcaDocumentKind } from "./schema";
import { ZatcaConfigError, ZatcaTransportError } from "./errors";
import { notifyZatcaOnce } from "./alerts";

/**
 * What becomes of a queued ZATCA document when something goes wrong — the one
 * place that decides, shared by the worker and by the sign-at-sale path so a
 * failure means the same thing wherever it happens.
 *
 * THE DISTINCTION THAT MATTERS (PRD-003 B.6; Technical Guidelines §7): a signed
 * document holds a counter and a link in its sequence, so "give up" is almost
 * never the right answer. Three outcomes, by what can make the problem go away:
 *
 *   WAITING   (`pending` + `problem_code`) — the SETUP is wrong, not the
 *             document: a suspended or un-onboarded unit, refused credentials, a
 *             missing server key, an undecided tenant setting; or ZATCA is
 *             unreachable. The row is re-examined on a schedule and moves on BY
 *             ITSELF when the cause is gone. Nothing about it is terminal.
 *   FAILED    (`failed` + `problem_code`) — this sale's own data cannot become a
 *             valid document (VAT off, figures that do not add up, a credit note
 *             whose invoice will never exist). Retrying changes nothing; a
 *             person must act, and can then re-queue it. Only ever an UNSIGNED
 *             row, so no counter is stranded.
 *   UNEXPECTED (`pending` + `zatca-unexpected`) — none of the above: an error
 *             nobody classified. Retried, never mislabelled as transport, and
 *             surfaced to the owner after a few attempts.
 *   REJECTED  — ZATCA refused the document. Terminal. Its counter and hash stay
 *             in the chain; the answer is a NEW document.
 *
 * Every write here is conditional on a `guard` — the worker's claim lease, or
 * "still unsigned and pending" on the sale path — so a row two actors hold can
 * only be settled by one of them.
 */

export const ZATCA_AUDIT_ACTIONS = {
  reported: "zatca.submission.reported",
  cleared: "zatca.submission.cleared",
  rejected: "zatca.submission.rejected",
  failed: "zatca.submission.failed",
  unexpected: "zatca.submission.unexpected",
} as const;

/** How long a WAITING row sleeps before its cause is looked at again. */
export const WAITING_RECHECK_MS = 30 * 60 * 1000;
const BACKOFF_BASE_MS = 30 * 1000;
const BACKOFF_CEILING_MS = 30 * 60 * 1000;
const DEFERRAL_BASE_MS = 60 * 1000;
const DEFERRAL_CEILING_MS = 60 * 60 * 1000;
/** A credit note waits this many times for its invoice (about seven hours with
 *  the backoff above) before it is failed and the owner told. */
export const MAX_DEFERRALS = 12;

/** Document errors that are really an open TENANT DECISION: they clear by
 *  themselves when the setting is chosen, so the row waits instead of failing. */
const WAITING_DOCUMENT_CODES: ReadonlySet<string> = new Set(["zatca-delivery-fee-undecided"]);

export type SubmissionRef = { id: string; kind: ZatcaDocumentKind; attempts: number; deferrals: number };
export type ProblemOutcome = "failed" | "blocked" | "retrying" | "unexpected" | "deferred" | "lost";

/** An unexpected error is surfaced to the owner from this attempt on. */
export const UNEXPECTED_SURFACE_AFTER = 3;

const systemActor = (tenantId: string): AuditContext => ({ tenantId, actorUserId: null, fingerprint: emptyFingerprint() });

/** "Still queued and not yet signed" — the guard for the sign-at-sale path,
 *  which holds no claim lease. */
export function unsignedGuard(tenantId: string, submissionId: string): SQL {
  return and(
    eq(zatcaSubmissions.tenantId, tenantId), eq(zatcaSubmissions.id, submissionId),
    eq(zatcaSubmissions.status, "pending"), isNull(zatcaSubmissions.uuid),
  )!;
}

/** Technical detail for `last_error` (support-facing). Our own error classes
 *  compose their messages; anything else is third-party text, summarised only. */
function technicalDetail(err: unknown): string {
  if (err instanceof FiscalDocumentError || err instanceof ZatcaConfigError || err instanceof ZatcaTransportError) {
    return `${err.code}: ${err.message}`.slice(0, 1000);
  }
  return redactedErrorSummary(err);
}

/** WAITING on setup: stays `pending`, looked at again later, owner told once a day. */
export async function blockZatcaRow(
  tenantId: string, row: SubmissionRef, code: string, detail: string, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions)
      .set({ problemCode: code, lastError: detail, nextAttemptAt: new Date(now().getTime() + WAITING_RECHECK_MS) })
      .where(guard).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "lost" as const;
    // The technical detail — which may name a deployment setting — goes to the
    // LOG, where whoever fixes the deployment looks; the owner gets owner words.
    console.warn(`[fiscal] ZATCA submission ${row.id} (tenant ${tenantId}) is waiting: ${detail}`);
    await notifyZatcaOnce(tx, tenantId, code, now(), { submissionId: row.id });
    return "blocked" as const;
  });
}

/** FAILED: a person is needed. Audited; owner told once a day per cause. */
export async function failZatcaRow(
  tenantId: string, row: SubmissionRef, code: string, detail: string, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions)
      .set({ status: "failed", problemCode: code, lastError: detail, nextAttemptAt: now() })
      .where(guard).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "lost" as const;
    await recordAuditEvent(systemActor(tenantId), {
      action: ZATCA_AUDIT_ACTIONS.failed,
      entityType: "zatca_submission",
      entityId: row.id,
      summary: `ZATCA ${row.kind.replace(/_/g, " ")} could not be issued and needs attention`,
      // The CODE only. Error text can name deployment settings; the audit trail
      // is read by people who should not be shown them.
      metadata: { kind: row.kind, problemCode: code },
      actorType: "system",
    }, tx);
    await notifyZatcaOnce(tx, tenantId, code, now(), { submissionId: row.id });
    return "failed" as const;
  });
}

/** Transport failure: the same document again, later. Capped backoff, never abandoned. */
async function retryZatcaRow(
  tenantId: string, row: SubmissionRef, err: unknown, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  const attempts = row.attempts + 1;
  const floorMs = err instanceof ZatcaTransportError && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 0;
  const backoffMs = Math.max(Math.min(2 ** Math.min(attempts, 16) * BACKOFF_BASE_MS, BACKOFF_CEILING_MS), floorMs);
  const written = await withTenant(tenantId, (tx) => tx.update(zatcaSubmissions)
    .set({
      attempts, problemCode: "zatca-transport", lastError: technicalDetail(err),
      nextAttemptAt: new Date(now().getTime() + backoffMs),
    })
    .where(guard).returning({ id: zatcaSubmissions.id }));
  return written.length === 0 ? "lost" : "retrying";
}

/**
 * A credit note whose invoice is not issued yet: wait, with a growing interval,
 * a BOUNDED number of times. Past the bound it is failed and the owner told —
 * it must not sit in the queue forever, re-examined on every pass.
 */
export async function deferZatcaRow(
  tenantId: string, row: SubmissionRef, reason: string, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  const deferrals = row.deferrals + 1;
  if (deferrals >= MAX_DEFERRALS) {
    return failZatcaRow(
      tenantId, row, "zatca-original-invoice-not-issued",
      `zatca-original-invoice-not-issued: gave up after ${deferrals} waits — ${reason}`, now, guard,
    );
  }
  const waitMs = Math.min(2 ** (deferrals - 1) * DEFERRAL_BASE_MS, DEFERRAL_CEILING_MS);
  const written = await withTenant(tenantId, (tx) => tx.update(zatcaSubmissions)
    .set({
      deferrals, problemCode: "zatca-original-invoice-not-issued", lastError: reason,
      nextAttemptAt: new Date(now().getTime() + waitMs),
    })
    .where(guard).returning({ id: zatcaSubmissions.id }));
  return written.length === 0 ? "lost" : "deferred";
}

/**
 * An error nobody classified — a bug, or data this code did not anticipate (a
 * bare `Error` from the decimal helpers, a row that vanished). It is NOT called
 * a transport failure: that label would hide it for ever behind "ZATCA is
 * unreachable, retrying". It keeps its own cause, is retried on the same capped
 * backoff (the fix may be a deploy away, and the document must still go), and
 * from the third attempt is the owner's to see — alerted, and on the attention
 * list, and recorded once in the audit trail. The error itself goes to the log;
 * the row keeps only its class.
 */
async function unexpectedZatcaRow(
  tenantId: string, row: SubmissionRef, err: unknown, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  const attempts = row.attempts + 1;
  const backoffMs = Math.min(2 ** Math.min(attempts, 16) * BACKOFF_BASE_MS, BACKOFF_CEILING_MS);
  console.error(`[fiscal] unexpected error on ZATCA submission ${row.id} (tenant ${tenantId}), attempt ${attempts}`, err);
  return withTenant(tenantId, async (tx) => {
    const written = await tx.update(zatcaSubmissions)
      .set({
        attempts, problemCode: "zatca-unexpected", lastError: redactedErrorSummary(err),
        nextAttemptAt: new Date(now().getTime() + backoffMs),
      })
      .where(guard).returning({ id: zatcaSubmissions.id });
    if (written.length === 0) return "lost" as const;
    // Audited ONCE, at the attempt that surfaces it: an unexplained failure of
    // a tax document belongs in the trail, a line per retry does not. The code
    // only — the error text may name deployment settings (it is in the log).
    if (attempts === UNEXPECTED_SURFACE_AFTER) {
      await recordAuditEvent(systemActor(tenantId), {
        action: ZATCA_AUDIT_ACTIONS.unexpected,
        entityType: "zatca_submission",
        entityId: row.id,
        summary: `ZATCA ${row.kind.replace(/_/g, " ")} keeps failing with an unexpected error; still being retried`,
        metadata: { kind: row.kind, problemCode: "zatca-unexpected", attempts },
        actorType: "system",
      }, tx);
    }
    if (attempts >= UNEXPECTED_SURFACE_AFTER) {
      await notifyZatcaOnce(tx, tenantId, "zatca-unexpected", now(), { submissionId: row.id });
    }
    return "unexpected" as const;
  });
}

/** Routes a thrown error to its outcome — see the module comment. */
export async function settleZatcaProblem(
  tenantId: string, row: SubmissionRef, err: unknown, now: () => Date, guard: SQL,
): Promise<ProblemOutcome> {
  if (err instanceof FiscalDocumentError) {
    return WAITING_DOCUMENT_CODES.has(err.code)
      ? blockZatcaRow(tenantId, row, err.code, technicalDetail(err), now, guard)
      : failZatcaRow(tenantId, row, err.code, technicalDetail(err), now, guard);
  }
  if (err instanceof ZatcaConfigError) return blockZatcaRow(tenantId, row, err.code, technicalDetail(err), now, guard);
  // TRANSPORT IS WHAT WE POSITIVELY RECOGNISE: the transport raises exactly one
  // class for "the call did not land". Everything else is unexpected.
  if (err instanceof ZatcaTransportError) return retryZatcaRow(tenantId, row, err, now, guard);
  return unexpectedZatcaRow(tenantId, row, err, now, guard);
}

/** Clears a claim lease the worker will not use (out of time): due again at once. */
export async function releaseZatcaRow(tenantId: string, guard: SQL): Promise<void> {
  await withTenant(tenantId, (tx) => tx.update(zatcaSubmissions).set({ nextAttemptAt: ZATCA_DUE_IMMEDIATELY }).where(guard));
}
