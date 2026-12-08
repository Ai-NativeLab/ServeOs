import { describe, it, expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents, auditChainHeads } from "@/server/audit/schema";
import { verifyChain } from "@/server/audit/verifier";
import { tenantSettings } from "@/server/tenancy/schema";
import { FakeGateway } from "@/server/payments/gateway";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import {
  closeRun, getRun, resolveException, runDailyClose, runScheduledDailyCloses, verifyRunDigest,
  DayClosedError, ReconciliationForbiddenError, RunNotOpenError, RunProvisionalError, UnresolvedExceptionsError, ResolutionNoteRequiredError,
} from "./daily-close";
import { reconciliationExceptions, reconciliationRuns } from "./schema";
import { cairo, seedOrder, seedPayment, seedReconTenant, seedShift, type ReconSeed } from "./test-support";

const DAY = "2026-12-01";
const AFTER = new Date("2026-12-02T06:00:00Z");

const owner = (s: ReconSeed) => ({ tenantId: s.tenantId, userId: s.userId, permissions: ROLE_PERMISSIONS.owner });

/** One balanced POS cash sale in a counted drawer, one underpaid sale, and a drawer short by 20. */
async function seedDay(s: ReconSeed) {
  const shift = await seedShift(s, { openingFloat: "200.00", openedAt: cairo("2026-12-01T08:00:00"), closedAt: cairo("2026-12-01T20:00:00"), counted: "280.00" });
  const a = await seedOrder(s, { total: "100.00", placedAt: cairo("2026-12-01T10:00:00") });
  await seedPayment(s, { orderId: a.id, amount: "100.00", shiftId: shift.id, createdAt: cairo("2026-12-01T10:00:00") });
  const b = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "70.00", placedAt: cairo("2026-12-01T11:00:00") });
  await seedPayment(s, { orderId: b.id, method: "card", amount: "60.00", gatewayProvider: "paymob", processorTxnId: "pm-dc-1", createdAt: cairo("2026-12-01T11:05:00") });
  return { shift, a, b };
}

async function resolveAll(s: ReconSeed, runId: string) {
  const { exceptions } = await getRun(s.tenantId, runId);
  for (const e of exceptions) await resolveException(owner(s), e.id, `checked: ${e.type}`);
}

describe("daily close", () => {
  it("writes one run with its exception rows, totals by channel and method, and the headline numbers", async () => {
    const s = await seedReconTenant();
    const { shift, b } = await seedDay(s);
    const { run, exceptions } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });

    expect(run).toMatchObject({
      businessDate: DAY, timezone: "Africa/Cairo", kind: "daily_close", status: "open", provisional: false,
      expectedCashMinor: 30000, countedCashMinor: 28000, varianceMinor: -2000, exceptionCount: 2, runByUserId: s.userId,
      layerStatus: { order_tender: "exceptions", cash_drawer: "exceptions", settlement: "unavailable" },
    });
    expect(run.windowStart.toISOString()).toBe("2026-11-30T22:00:00.000Z");
    expect(exceptions.map((e) => [e.layer, e.type, e.amountMinor]).sort()).toEqual([
      ["cash_drawer", "cash_variance", -2000],
      ["order_tender", "underpaid", -1000],
    ]);
    expect(exceptions.find((e) => e.type === "underpaid")!.orderId).toBe(b.id);
    expect(exceptions.find((e) => e.type === "cash_variance")!.shiftId).toBe(shift.id);
    const totals = run.totals as { orderTender: { payments: unknown }; settlement: { reason: string; awaitingSettlement: unknown } };
    expect(totals.orderTender.payments).toEqual({ pos: { cash: 10000 }, web: { card: 6000 } });
    // Gateway money with no gateway connection to report on it.
    expect(totals.settlement).toMatchObject({ reason: "not_connected", awaitingSettlement: { count: 1, minor: 6000 } });

    const audit = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "reconciliation.run_created")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ entityId: run.id, actorUserId: s.userId });
  });

  it("re-running an open day supersedes the old run and carries each resolution onto the same break", async () => {
    const s = await seedReconTenant();
    await seedDay(s);
    const first = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    const variance = first.exceptions.find((e) => e.type === "cash_variance")!;
    await resolveException(owner(s), variance.id, "Cashier short 20, deducted from tips");

    const second = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    expect(second.run.id).not.toBe(first.run.id);
    const old = await getRun(s.tenantId, first.run.id);
    expect(old.run.status).toBe("superseded");
    const carried = second.exceptions.find((e) => e.type === "cash_variance")!;
    expect(carried).toMatchObject({ resolutionNote: "Cashier short 20, deducted from tips", resolvedByUserId: s.userId, carriedFromExceptionId: variance.id });
    expect(second.exceptions.find((e) => e.type === "underpaid")!.resolvedAt).toBeNull();
    // Nothing on a superseded run can be resolved any more.
    const stale = first.exceptions.find((e) => e.type === "underpaid")!;
    await expect(resolveException(owner(s), stale.id, "late")).rejects.toBeInstanceOf(RunNotOpenError);
  });

  it("resolving needs reconciliation:manage and a note, and is audited", async () => {
    const s = await seedReconTenant();
    await seedDay(s);
    const { exceptions } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    const e = exceptions[0];
    await expect(resolveException(owner(s), e.id, "   ")).rejects.toBeInstanceOf(ResolutionNoteRequiredError);
    await expect(resolveException({ ...owner(s), permissions: ROLE_PERMISSIONS.staff }, e.id, "ok")).rejects.toBeInstanceOf(ReconciliationForbiddenError);
    await resolveException(owner(s), e.id, "Verified with the bank");
    const audit = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "reconciliation.exception_resolved")));
    expect(audit).toEqual([expect.objectContaining({ entityId: e.id, actorUserId: s.userId })]);
    expect(audit[0].metadata).toMatchObject({ note: "Verified with the bank", type: e.type, amountMinor: e.amountMinor });
  });

  it("a manager can run and close; staff cannot run", async () => {
    const s = await seedReconTenant();
    await expect(runDailyClose({ ...owner(s), permissions: ROLE_PERMISSIONS.staff }, DAY, { gateway: null, now: AFTER })).rejects.toBeInstanceOf(ReconciliationForbiddenError);
    const { run } = await runDailyClose({ ...owner(s), permissions: ROLE_PERMISSIONS.manager }, DAY, { gateway: null, now: AFTER });
    const closed = await closeRun({ ...owner(s), permissions: ROLE_PERMISSIONS.manager }, run.id, { now: AFTER });
    expect(closed.status).toBe("closed");
  });

  it("refuses to close before the day ends or with an exception unresolved; then closes, anchored into the audit chain", async () => {
    const s = await seedReconTenant();
    await seedDay(s);
    const early = await runDailyClose(owner(s), DAY, { gateway: null, now: cairo("2026-12-01T21:00:00") });
    expect(early.run.provisional).toBe(true);
    await expect(closeRun(owner(s), early.run.id, { now: AFTER })).rejects.toBeInstanceOf(RunProvisionalError);

    const { run } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    await expect(closeRun(owner(s), run.id, { now: AFTER })).rejects.toBeInstanceOf(UnresolvedExceptionsError);
    await resolveAll(s, run.id);
    const closed = await closeRun(owner(s), run.id, { now: AFTER });

    expect(closed).toMatchObject({ status: "closed", closedByUserId: s.userId });
    expect(closed.digest).toMatch(/^[0-9a-f]{64}$/);
    const [head] = await withTenant(s.tenantId, (tx) => tx.select().from(auditChainHeads).where(eq(auditChainHeads.tenantId, s.tenantId)));
    const [anchor] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, s.tenantId), eq(auditEvents.seq, head.seq))));
    expect(anchor).toMatchObject({ id: closed.auditEventId, action: "reconciliation.day_closed", entityId: run.id, entryHash: closed.auditEntryHash });
    expect(anchor.seq).toBe(closed.auditSeq);
    expect(anchor.metadata).toMatchObject({ digest: closed.digest, businessDate: DAY, varianceMinor: -2000, exceptionCount: 2 });
    expect(await verifyRunDigest(s.tenantId, run.id)).toEqual({ ok: true, problems: [] });
    expect((await verifyChain(s.tenantId)).ok).toBe(true);
  });

  it("a closed day is immutable: no second close, no resolution, a re-run is a correction that names it", async () => {
    const s = await seedReconTenant();
    await seedDay(s);
    const { run } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    await resolveAll(s, run.id);
    await closeRun(owner(s), run.id, { now: AFTER });

    await expect(closeRun(owner(s), run.id, { now: AFTER })).rejects.toBeInstanceOf(RunNotOpenError);
    await expect(runDailyClose(owner(s), DAY, { gateway: null, now: AFTER })).rejects.toBeInstanceOf(DayClosedError);

    const correction = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER, correctionReason: "Late card refund found" });
    expect(correction.run).toMatchObject({ kind: "correction", correctsRunId: run.id, correctionReason: "Late card refund found", status: "open" });
    // Resolutions from the closed run are carried, so only new breaks need review.
    expect(correction.exceptions.every((e) => e.resolvedAt !== null)).toBe(true);
    const closedCorrection = await closeRun(owner(s), correction.run.id, { now: AFTER });
    expect(closedCorrection.status).toBe("closed");
    expect((await getRun(s.tenantId, run.id)).run.status).toBe("closed");
  });

  it("verifyRunDigest catches a closed run altered behind the trigger's back", async () => {
    const s = await seedReconTenant();
    await seedDay(s);
    const { run } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    await resolveAll(s, run.id);
    await closeRun(owner(s), run.id, { now: AFTER });

    await withTenant(s.tenantId, async (tx) => {
      await tx.execute(sql`ALTER TABLE reconciliation_exceptions DISABLE TRIGGER reconciliation_exceptions_immutable`);
      await tx.update(reconciliationExceptions).set({ amountMinor: 0 }).where(eq(reconciliationExceptions.runId, run.id));
      await tx.execute(sql`ALTER TABLE reconciliation_exceptions ENABLE TRIGGER reconciliation_exceptions_immutable`);
    });
    const verdict = await verifyRunDigest(s.tenantId, run.id);
    expect(verdict.ok).toBe(false);
    expect(verdict.problems).toContain("digest_mismatch");
  });

  it("uses the merchant's drawer tolerance from the shift policy", async () => {
    const s = await seedReconTenant();
    await withTenant(s.tenantId, (tx) => tx.insert(tenantSettings).values({ tenantId: s.tenantId, data: { shiftPolicy: { varianceThreshold: 25 } } }));
    await seedDay(s);
    const { exceptions, run } = await runDailyClose(owner(s), DAY, { gateway: null, now: AFTER });
    expect(exceptions.map((e) => e.type)).toEqual(["underpaid"]);
    expect(run.varianceMinor).toBe(-2000);
  });

  it("imports settlement through the tenant's gateway before reconciling, and reads unavailable when the provider has none", async () => {
    const s = await seedReconTenant();
    const o = await seedOrder(s, { channel: "web", paymentMethod: "card", total: "100.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s, { orderId: o.id, method: "card", amount: "100.00", gatewayProvider: "fake", processorTxnId: "fk-dc", createdAt: cairo("2026-12-01T09:05:00") });
    const gateway = new FakeGateway({ settlement: [{ externalBatchId: "B-dc", payoutDate: DAY, currency: "EGP", reportedNetMinor: 9725, lines: [{ processorTxnId: "fk-dc", grossMinor: 10000, feeMinor: 275, netMinor: 9725 }] }] });
    const { run } = await runDailyClose(owner(s), DAY, { gateway, now: AFTER });
    expect(gateway.calls.map((c) => c.op)).toEqual(["fetchSettlement"]);
    expect(run).toMatchObject({ matchedLines: 1, unmatchedLines: 0, feesMinor: 275, layerStatus: expect.objectContaining({ settlement: "balanced" }) });

    const s2 = await seedReconTenant();
    const o2 = await seedOrder(s2, { channel: "web", paymentMethod: "card", total: "100.00", placedAt: cairo("2026-12-01T09:00:00") });
    await seedPayment(s2, { orderId: o2.id, method: "card", amount: "100.00", gatewayProvider: "fake", processorTxnId: "fk-dc2", createdAt: cairo("2026-12-01T09:05:00") });
    const none = await runDailyClose(owner(s2), DAY, { gateway: new FakeGateway(), now: AFTER });
    expect(none.run.layerStatus.settlement).toBe("unavailable");
    expect((none.run.totals as { settlement: { reason: string } }).settlement.reason).toBe("settlement_unsupported");
  });

  it("the schedule runs yesterday in each tenant's time zone once, as the system, and never closes it", async () => {
    const a = await seedReconTenant();
    const b = await seedReconTenant({ timeZone: "Asia/Riyadh" });
    const now = new Date("2026-12-02T01:30:00Z"); // 03:30 in Cairo, 04:30 in Riyadh on the 2nd.
    const first = await runScheduledDailyCloses(now, { gatewayFor: async () => null });
    expect(first).toMatchObject({ ran: 2, failed: 0 });
    const second = await runScheduledDailyCloses(now, { gatewayFor: async () => null });
    expect(second).toMatchObject({ ran: 0, skipped: 2 });
    for (const t of [a, b]) {
      const runs = await withTenant(t.tenantId, (tx) => tx.select().from(reconciliationRuns));
      expect(runs).toEqual([expect.objectContaining({ businessDate: DAY, status: "open", runByUserId: null, provisional: false })]);
    }
  });

  it("the schedule redoes a day that only has a run taken before it ended", async () => {
    const s = await seedReconTenant();
    const early = await runDailyClose(owner(s), DAY, { gateway: null, now: cairo("2026-12-01T18:00:00") });
    expect(early.run.provisional).toBe(true);
    expect(await runScheduledDailyCloses(new Date("2026-12-02T01:30:00Z"), { gatewayFor: async () => null })).toMatchObject({ ran: 1 });
    const runs = await withTenant(s.tenantId, (tx) => tx.select().from(reconciliationRuns));
    expect(runs.map((r) => [r.status, r.provisional]).sort()).toEqual([["open", false], ["superseded", true]]);
  });
});
