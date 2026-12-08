import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { sha256Hex } from "@/server/audit/canonical";
import { auditEvents, auditChainHeads } from "@/server/audit/schema";
import { tenants } from "@/server/tenancy/schema";
import { getShiftPolicy } from "@/server/tenancy/settings";
import { loadTenantGateway } from "@/server/payments/gateway/config";
import { GatewaySettlementUnsupportedError } from "@/server/payments/gateway/errors";
import type { PaymentGateway } from "@/server/payments/gateway/types";
import type { Permission } from "@/server/rbac/permissions";
import { businessDayWindow, localDate, previousDate, assertBusinessDate, type BusinessDayWindow } from "./business-day";
import { orderTenderLayer } from "./order-tender";
import { cashDrawerLayer } from "./cash-drawer";
import { importSettlement, settlementLayer, SettlementImportError, type SettlementAvailability } from "./settlement";
import {
  reconciliationRuns, reconciliationExceptions,
  type LayerStatus, type ReconLayer, type ReconciliationException, type ReconciliationRun,
} from "./schema";
import { exceptionFingerprint, type ExceptionDraft } from "./types";

/**
 * The daily close (design addendum §B6): one run per tenant per business day
 * that executes the three layers, records the day's totals and exceptions,
 * is reviewed (each exception resolved with a note) and closed by an owner or
 * manager. Closing anchors a digest of the run into the tenant's audit hash
 * chain; a closed run is immutable (a trigger refuses any UPDATE), and a later
 * look at the day is a `correction` run that names it.
 */

export type ReconActor = {
  tenantId: string;
  /** Null only for the scheduler (the system). */
  userId: string | null;
  /** Required for a person: `reconciliation:manage` (owner and manager). */
  permissions?: readonly Permission[];
  fingerprint?: AuditFingerprint;
};

export class ReconciliationForbiddenError extends Error {
  constructor() { super("Reconciliation needs the reconciliation:manage permission"); this.name = "ReconciliationForbiddenError"; }
}
export class DayClosedError extends Error {
  constructor(public readonly closedRunId: string) {
    super("This day is closed. Run a correction and say why."); this.name = "DayClosedError";
  }
}
export class RunNotFoundError extends Error {
  constructor() { super("Reconciliation run not found"); this.name = "RunNotFoundError"; }
}
export class RunNotOpenError extends Error {
  constructor(public readonly status: string) { super(`This run is ${status}; only the open run of a day can change`); this.name = "RunNotOpenError"; }
}
export class RunProvisionalError extends Error {
  constructor() { super("This run was taken before the day ended. Run the day again, then close it."); this.name = "RunProvisionalError"; }
}
export class UnresolvedExceptionsError extends Error {
  constructor(public readonly count: number) { super(`${count} exception(s) still need a resolution note`); this.name = "UnresolvedExceptionsError"; }
}
export class ResolutionNoteRequiredError extends Error {
  constructor() { super("A resolution needs a note (1–2000 characters)"); this.name = "ResolutionNoteRequiredError"; }
}
export class ExceptionNotFoundError extends Error {
  constructor() { super("Exception not found"); this.name = "ExceptionNotFoundError"; }
}
export class ExceptionAlreadyResolvedError extends Error {
  constructor() { super("This exception is already resolved"); this.name = "ExceptionAlreadyResolvedError"; }
}

function assertCanManage(actor: ReconActor): void {
  if (actor.userId === null) return; // the scheduler
  if (!actor.permissions?.includes("reconciliation:manage")) throw new ReconciliationForbiddenError();
}

function auditCtx(actor: ReconActor) {
  return { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() };
}

export type RunDailyCloseOptions = {
  /** The tenant's gateway; omitted → loaded from its connection; null → none. */
  gateway?: PaymentGateway | null;
  /** Required once the day is closed: the run becomes a correction of the latest closed run. */
  correctionReason?: string;
  now?: Date;
  lagDays?: number;
};

async function tenantTimeZone(tenantId: string): Promise<string> {
  // `tenants` is the control table: readable without a tenant context.
  const [t] = await db.select({ timezone: tenants.timezone }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!t) throw new Error("unknown tenant");
  return t.timezone;
}

/** Fetches and imports the day's settlement, outside the run's transaction (network). Never throws. */
async function fetchSettlementFor(
  actor: ReconActor, gateway: PaymentGateway | null, w: BusinessDayWindow,
): Promise<SettlementAvailability> {
  if (!gateway) return { status: "not_connected" };
  try {
    const batches = await gateway.fetchSettlement({ from: w.start, to: w.end });
    await importSettlement({ tenantId: actor.tenantId, userId: actor.userId, fingerprint: actor.fingerprint }, gateway.name, batches);
    return { status: "available", provider: gateway.name };
  } catch (e) {
    if (e instanceof GatewaySettlementUnsupportedError) return { status: "unavailable", provider: gateway.name, reason: "settlement_unsupported" };
    if (e instanceof SettlementImportError) return { status: "unavailable", provider: gateway.name, reason: "invalid_settlement_data" };
    console.error(`[reconciliation] settlement fetch failed for tenant ${actor.tenantId}`, e instanceof Error ? e.name : "error");
    return { status: "unavailable", provider: gateway.name, reason: "fetch_failed" };
  }
}

/**
 * Runs the three layers for `businessDate` (YYYY-MM-DD, tenant time zone) and
 * writes a new run. The day's previous open run, if any, becomes `superseded`;
 * a resolution on the same break (same fingerprint) is carried onto the new
 * run. Once the day is closed, `correctionReason` is required.
 */
export async function runDailyClose(
  actor: ReconActor, businessDate: string, opts: RunDailyCloseOptions = {},
): Promise<{ run: ReconciliationRun; exceptions: ReconciliationException[] }> {
  assertCanManage(actor);
  assertBusinessDate(businessDate);
  const now = opts.now ?? new Date();
  const timeZone = await tenantTimeZone(actor.tenantId);
  const window = await withTenant(actor.tenantId, (tx) => businessDayWindow(tx, businessDate, timeZone));
  const gateway = opts.gateway !== undefined ? opts.gateway : (await loadTenantGateway(actor.tenantId))?.gateway ?? null;
  const availability = await fetchSettlementFor(actor, gateway, window);
  const policy = await getShiftPolicy(actor.tenantId);
  const varianceToleranceMinor = Math.round(policy.varianceThreshold * 100);
  const reason = opts.correctionReason?.trim() || null;

  return withTenant(actor.tenantId, async (tx) => {
    // One run of a tenant's day at a time.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`recon:${actor.tenantId}:${businessDate}`})::bigint)`);
    const dayRuns = await tx.select().from(reconciliationRuns)
      .where(eq(reconciliationRuns.businessDate, businessDate)).orderBy(desc(reconciliationRuns.createdAt));
    const lastClosed = dayRuns.find((r) => r.status === "closed") ?? null;
    const open = dayRuns.find((r) => r.status === "open") ?? null;
    if (lastClosed && !reason) throw new DayClosedError(lastClosed.id);
    const previous = open ?? lastClosed;

    const a = await orderTenderLayer(tx, window);
    const b = await cashDrawerLayer(tx, window, { varianceToleranceMinor });
    const c = await settlementLayer(tx, window, { availability, lagDays: opts.lagDays });
    const drafts = [...a.exceptions, ...b.exceptions, ...c.exceptions];

    const layerStatus: Record<ReconLayer, LayerStatus> = {
      order_tender: a.exceptions.length ? "exceptions" : "balanced",
      cash_drawer: b.exceptions.length ? "exceptions" : (b.totals.shifts.length || b.totals.openShifts ? "balanced" : "not_applicable"),
      settlement: c.status,
    };

    if (open) {
      await tx.update(reconciliationRuns).set({ status: "superseded" }).where(eq(reconciliationRuns.id, open.id));
    }
    const [run] = await tx.insert(reconciliationRuns).values({
      tenantId: actor.tenantId, businessDate, timezone: timeZone, windowStart: window.start, windowEnd: window.end,
      kind: lastClosed ? "correction" : "daily_close", status: "open", provisional: now < window.end,
      correctsRunId: lastClosed?.id ?? null, correctionReason: lastClosed ? reason : null,
      layerStatus,
      totals: { orderTender: a.totals, cashDrawer: b.totals, settlement: c.totals, varianceToleranceMinor },
      expectedCashMinor: b.totals.expectedCashMinor, countedCashMinor: b.totals.countedCashMinor, varianceMinor: b.totals.varianceMinor,
      matchedLines: c.totals.matchedLines, unmatchedLines: c.totals.unmatchedLines, feesMinor: c.totals.feesMinor,
      exceptionCount: drafts.length, runByUserId: actor.userId,
    }).returning();

    const carried = new Map<string, ReconciliationException>();
    if (previous) {
      const prior = await tx.select().from(reconciliationExceptions).where(eq(reconciliationExceptions.runId, previous.id));
      for (const e of prior) if (e.resolvedAt) carried.set(e.fingerprint, e);
    }
    const seen = new Map<string, number>();
    const rows = drafts.map((d) => {
      let fingerprint = exceptionFingerprint(d);
      const n = seen.get(fingerprint) ?? 0;
      seen.set(fingerprint, n + 1);
      if (n > 0) fingerprint = `${fingerprint}#${n}`;
      const from = carried.get(fingerprint);
      return {
        tenantId: actor.tenantId, runId: run.id, layer: d.layer, type: d.type, fingerprint,
        amountMinor: d.amountMinor, expectedMinor: d.expectedMinor ?? null, actualMinor: d.actualMinor ?? null,
        orderId: d.orderId ?? null, orderPaymentId: d.orderPaymentId ?? null, refundId: d.refundId ?? null,
        shiftId: d.shiftId ?? null, settlementLineId: d.settlementLineId ?? null, detail: d.detail,
        resolvedByUserId: from?.resolvedByUserId ?? null, resolvedAt: from?.resolvedAt ?? null,
        resolutionNote: from?.resolutionNote ?? null, carriedFromExceptionId: from?.id ?? null,
      };
    });
    const exceptions = rows.length ? await tx.insert(reconciliationExceptions).values(rows).returning() : [];

    await recordAuditEvent(auditCtx(actor), {
      action: "reconciliation.run_created", entityType: "reconciliation_run", entityId: run.id,
      summary: `Reconciliation of ${businessDate}${lastClosed ? " (correction)" : ""}: ${drafts.length} exception(s)`,
      metadata: {
        businessDate, kind: run.kind, provisional: run.provisional, layerStatus, exceptionCount: drafts.length,
        supersededRunId: open?.id ?? null, correctsRunId: run.correctsRunId, correctionReason: run.correctionReason,
        varianceMinor: run.varianceMinor, feesMinor: run.feesMinor,
      },
      actorType: actor.userId ? "user" : "system",
    }, tx);

    return { run, exceptions: sortExceptions(exceptions) };
  });
}

function sortExceptions(rows: ReconciliationException[]): ReconciliationException[] {
  const order: Record<string, number> = { order_tender: 0, cash_drawer: 1, settlement: 2 };
  return [...rows].sort((x, y) => order[x.layer] - order[y.layer] || x.type.localeCompare(y.type) || x.fingerprint.localeCompare(y.fingerprint));
}

/** Acknowledges one exception of the day's open run with a note. Audited. */
export async function resolveException(actor: ReconActor, exceptionId: string, note: string): Promise<ReconciliationException> {
  assertCanManage(actor);
  if (actor.userId === null) throw new ReconciliationForbiddenError();
  const text = note.trim();
  if (!text || text.length > 2000) throw new ResolutionNoteRequiredError();
  return withTenant(actor.tenantId, async (tx) => {
    const [found] = await tx.select({ e: reconciliationExceptions, run: reconciliationRuns }).from(reconciliationExceptions)
      .innerJoin(reconciliationRuns, eq(reconciliationRuns.id, reconciliationExceptions.runId))
      .where(eq(reconciliationExceptions.id, exceptionId)).limit(1).for("update");
    if (!found) throw new ExceptionNotFoundError();
    if (found.run.status !== "open") throw new RunNotOpenError(found.run.status);
    if (found.e.resolvedAt) throw new ExceptionAlreadyResolvedError();
    const [updated] = await tx.update(reconciliationExceptions)
      .set({ resolvedByUserId: actor.userId, resolvedAt: new Date(), resolutionNote: text })
      .where(eq(reconciliationExceptions.id, exceptionId)).returning();
    await recordAuditEvent(auditCtx(actor), {
      action: "reconciliation.exception_resolved", entityType: "reconciliation_exception", entityId: exceptionId,
      summary: `Resolved ${found.e.type} on the reconciliation of ${found.run.businessDate}`,
      metadata: { runId: found.run.id, businessDate: found.run.businessDate, layer: found.e.layer, type: found.e.type, amountMinor: found.e.amountMinor, note: text },
      actorType: "user",
    }, tx);
    return updated;
  });
}

/** Everything the digest covers, in a canonical (key-sorted) JSON form. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function runDigest(run: ReconciliationRun, exceptions: ReconciliationException[], closedByUserId: string, closedAt: Date): string {
  return sha256Hex(canonicalJson({
    v: 1,
    run: {
      id: run.id, tenantId: run.tenantId, businessDate: run.businessDate, timezone: run.timezone,
      windowStart: run.windowStart, windowEnd: run.windowEnd, kind: run.kind, correctsRunId: run.correctsRunId,
      correctionReason: run.correctionReason, layerStatus: run.layerStatus, totals: run.totals,
      expectedCashMinor: run.expectedCashMinor, countedCashMinor: run.countedCashMinor, varianceMinor: run.varianceMinor,
      matchedLines: run.matchedLines, unmatchedLines: run.unmatchedLines, feesMinor: run.feesMinor, exceptionCount: run.exceptionCount,
      runByUserId: run.runByUserId, createdAt: run.createdAt, closedByUserId, closedAt,
    },
    exceptions: [...exceptions].sort((x, y) => (x.id < y.id ? -1 : 1)).map((e) => ({
      id: e.id, layer: e.layer, type: e.type, fingerprint: e.fingerprint, amountMinor: e.amountMinor,
      expectedMinor: e.expectedMinor, actualMinor: e.actualMinor, orderId: e.orderId, orderPaymentId: e.orderPaymentId,
      refundId: e.refundId, shiftId: e.shiftId, settlementLineId: e.settlementLineId, detail: e.detail,
      resolvedByUserId: e.resolvedByUserId, resolvedAt: e.resolvedAt, resolutionNote: e.resolutionNote,
    })),
  }));
}

/**
 * Closes the day's open run after review: the day must have ended (the run
 * was not provisional) and every exception must carry a resolution note.
 * Writes `reconciliation.day_closed` into the tenant's hash chain with the
 * run's digest and stores the anchor on the run, which is then immutable.
 */
export async function closeRun(actor: ReconActor, runId: string, opts: { now?: Date } = {}): Promise<ReconciliationRun> {
  assertCanManage(actor);
  if (actor.userId === null) throw new ReconciliationForbiddenError();
  const closedByUserId = actor.userId;
  return withTenant(actor.tenantId, async (tx) => {
    const [run] = await tx.select().from(reconciliationRuns).where(eq(reconciliationRuns.id, runId)).limit(1).for("update");
    if (!run) throw new RunNotFoundError();
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`recon:${actor.tenantId}:${run.businessDate}`})::bigint)`);
    if (run.status !== "open") throw new RunNotOpenError(run.status);
    if (run.provisional || (opts.now ?? new Date()) < run.windowEnd) throw new RunProvisionalError();
    const exceptions = await tx.select().from(reconciliationExceptions).where(eq(reconciliationExceptions.runId, runId));
    const unresolved = exceptions.filter((e) => !e.resolvedAt).length;
    if (unresolved) throw new UnresolvedExceptionsError(unresolved);

    // The DB clock, truncated to the millisecond a JS Date and timestamptz both keep.
    const closedAt = new Date((await tx.execute<{ now: Date | string }>(sql`SELECT date_trunc('milliseconds', now()) AS now`)).rows[0].now);
    const digest = runDigest(run, exceptions, closedByUserId, closedAt);
    await recordAuditEvent(auditCtx(actor), {
      action: "reconciliation.day_closed", entityType: "reconciliation_run", entityId: run.id,
      summary: `Closed the reconciliation of ${run.businessDate}${run.kind === "correction" ? " (correction)" : ""}`,
      metadata: {
        digest, businessDate: run.businessDate, kind: run.kind, correctsRunId: run.correctsRunId,
        exceptionCount: run.exceptionCount, varianceMinor: run.varianceMinor, expectedCashMinor: run.expectedCashMinor,
        countedCashMinor: run.countedCashMinor, feesMinor: run.feesMinor, layerStatus: run.layerStatus,
      },
      actorType: "user",
    }, tx);
    const [head] = await tx.select().from(auditChainHeads).where(eq(auditChainHeads.tenantId, actor.tenantId)).limit(1);
    const [anchor] = await tx.select().from(auditEvents)
      .where(and(eq(auditEvents.tenantId, actor.tenantId), eq(auditEvents.seq, head.seq))).limit(1);
    const [closed] = await tx.update(reconciliationRuns).set({
      status: "closed", closedByUserId, closedAt, digest,
      auditEventId: anchor.id, auditSeq: anchor.seq, auditEntryHash: anchor.entryHash,
    }).where(eq(reconciliationRuns.id, runId)).returning();
    return closed;
  });
}

/** Recomputes a closed run's digest and checks it against the run and its audit anchor. Read-only. */
export async function verifyRunDigest(tenantId: string, runId: string): Promise<{ ok: boolean; problems: string[] }> {
  return withTenant(tenantId, async (tx) => {
    const [run] = await tx.select().from(reconciliationRuns).where(eq(reconciliationRuns.id, runId)).limit(1);
    if (!run) throw new RunNotFoundError();
    if (run.status !== "closed" || !run.digest || !run.closedAt || !run.closedByUserId) return { ok: false, problems: ["not_closed"] };
    const exceptions = await tx.select().from(reconciliationExceptions).where(eq(reconciliationExceptions.runId, runId));
    const problems: string[] = [];
    if (runDigest(run, exceptions, run.closedByUserId, run.closedAt) !== run.digest) problems.push("digest_mismatch");
    const [anchor] = run.auditEventId ? await tx.select().from(auditEvents).where(eq(auditEvents.id, run.auditEventId)).limit(1) : [];
    if (!anchor) problems.push("anchor_missing");
    else {
      if ((anchor.metadata as { digest?: string }).digest !== run.digest) problems.push("anchor_digest_mismatch");
      if (anchor.entryHash !== run.auditEntryHash || anchor.seq !== run.auditSeq) problems.push("anchor_hash_mismatch");
    }
    return { ok: problems.length === 0, problems };
  });
}

// ---------------------------------------------------------------------------
// Reads

export async function getRun(tenantId: string, runId: string): Promise<{ run: ReconciliationRun; exceptions: ReconciliationException[] }> {
  return withTenant(tenantId, async (tx) => {
    const [run] = await tx.select().from(reconciliationRuns).where(eq(reconciliationRuns.id, runId)).limit(1);
    if (!run) throw new RunNotFoundError();
    const exceptions = await tx.select().from(reconciliationExceptions).where(eq(reconciliationExceptions.runId, runId));
    return { run, exceptions: sortExceptions(exceptions) };
  });
}

/** Every run of a day, newest first. */
export async function listRunsForDay(tenantId: string, businessDate: string): Promise<ReconciliationRun[]> {
  assertBusinessDate(businessDate);
  return withTenant(tenantId, (tx) => tx.select().from(reconciliationRuns)
    .where(eq(reconciliationRuns.businessDate, businessDate)).orderBy(desc(reconciliationRuns.createdAt)));
}

/** The run a day is read from: the open run under review, else the latest closed one (a correction wins). */
export async function currentRunForDay(tenantId: string, businessDate: string): Promise<{ run: ReconciliationRun; exceptions: ReconciliationException[] } | null> {
  const runs = await listRunsForDay(tenantId, businessDate);
  const pick = runs.find((r) => r.status === "open") ?? runs.find((r) => r.status === "closed");
  return pick ? getRun(tenantId, pick.id) : null;
}

/** Recent days with a run, newest first, for the dashboard's day list. */
export async function listRecentRuns(tenantId: string, limit = 14): Promise<ReconciliationRun[]> {
  return withTenant(tenantId, (tx) => tx.select().from(reconciliationRuns)
    .where(inArray(reconciliationRuns.status, ["open", "closed"]))
    .orderBy(desc(reconciliationRuns.businessDate), desc(reconciliationRuns.createdAt)).limit(limit));
}

/** Today's date in the tenant's time zone, and yesterday's. */
export async function tenantToday(tenantId: string, now = new Date()): Promise<{ today: string; yesterday: string; timeZone: string }> {
  const timeZone = await tenantTimeZone(tenantId);
  const today = localDate(now, timeZone);
  return { today, yesterday: previousDate(today), timeZone };
}

// ---------------------------------------------------------------------------
// Schedule

/**
 * For every live tenant, runs yesterday (in the tenant's time zone) if that
 * day has no run yet. Called hourly, so each tenant's day is picked up soon
 * after its own midnight. Never closes a day: closing is a person's review.
 */
export async function runScheduledDailyCloses(
  now = new Date(),
  opts: { gatewayFor?: (tenantId: string) => Promise<PaymentGateway | null> } = {},
): Promise<{ tenants: number; ran: number; skipped: number; failed: number }> {
  const live = await db.select({ id: tenants.id, timezone: tenants.timezone }).from(tenants)
    .where(inArray(tenants.status, ["active", "trial"])).orderBy(asc(tenants.createdAt));
  let ran = 0;
  let skipped = 0;
  let failed = 0;
  for (const t of live) {
    const day = previousDate(localDate(now, t.timezone));
    try {
      const existing = await listRunsForDay(t.id, day);
      if (existing.length) { skipped += 1; continue; }
      const gateway = opts.gatewayFor ? await opts.gatewayFor(t.id) : undefined;
      await runDailyClose({ tenantId: t.id, userId: null }, day, { now, ...(gateway !== undefined ? { gateway } : {}) });
      ran += 1;
    } catch (e) {
      failed += 1;
      console.error(`[reconciliation] scheduled close failed for tenant ${t.id} day ${day}`, e instanceof Error ? e.name : "error");
    }
  }
  return { tenants: live.length, ran, skipped, failed };
}

export type { ExceptionDraft };
