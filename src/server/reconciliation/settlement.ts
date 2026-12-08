import { and, eq, gte, inArray, isNotNull, lt } from "drizzle-orm";
import type { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orderPayments } from "@/server/pos/tender-schema";
import { refunds, refundPayments } from "@/server/pos/refund-schema";
import type { SettlementBatch, SettlementLine } from "@/server/payments/gateway/types";
import { businessDayWindow, previousDate, type BusinessDayWindow } from "./business-day";
import { toMinor, ties } from "./minor";
import { settlementBatches, settlementLines, type LayerStatus, type SettlementLineType, type SettlementMatchStatus } from "./schema";
import type { ExceptionDraft } from "./types";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Layer (c): external settlement (design addendum §B5).
 *
 * `importSettlement` stores what a gateway's `fetchSettlement` returned —
 * each batch once — and matches every line at import, by `processor_txn_id`,
 * to the tender (payment lines) or refund tender (refund lines) it settles.
 * `settlementLayer` then reads the batches paid out on a business day and the
 * gateway tenders that should have been settled by it. Neither ever changes
 * a tender.
 */

/** How long a captured gateway tender may wait for its payout line before it is raised. Paymob's real timing is UNVERIFIED (addendum §B8). */
export const SETTLEMENT_LAG_DAYS = 7;

export class SettlementImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettlementImportError";
  }
}

export type SettlementAvailability =
  | { status: "available"; provider: string }
  /** The provider cannot report settlement (Paymob documents no API), or the fetch failed. */
  | { status: "unavailable"; provider: string; reason: string }
  | { status: "not_connected" };

export type SettlementTotals = {
  provider: string | null;
  reason?: string;
  batches: { id: string; externalBatchId: string; grossMinor: number; feeMinor: number; netMinor: number; reportedNetMinor: number | null }[];
  matchedLines: number;
  unmatchedLines: number;
  grossMinor: number;
  feesMinor: number;
  netMinor: number;
  /** Gateway tenders of the day no payout line names yet — normal until the lag passes. */
  awaitingSettlement: { count: number; minor: number };
  lagDays: number;
};

const LINE_TYPES = new Set(["payment", "refund", "fee", "adjustment"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validate(batches: SettlementBatch[]): void {
  for (const b of batches) {
    if (!b.externalBatchId?.trim()) throw new SettlementImportError("a settlement batch needs its provider's batch id");
    if (!DATE_RE.test(b.payoutDate)) throw new SettlementImportError(`batch ${b.externalBatchId}: payout date must be YYYY-MM-DD`);
    if (b.reportedNetMinor !== undefined && !Number.isSafeInteger(b.reportedNetMinor)) {
      throw new SettlementImportError(`batch ${b.externalBatchId}: amounts must be whole minor units`);
    }
    for (const l of b.lines) {
      if (!l.processorTxnId?.trim()) throw new SettlementImportError(`batch ${b.externalBatchId}: a line has no transaction id`);
      if (l.type !== undefined && !LINE_TYPES.has(l.type)) throw new SettlementImportError(`batch ${b.externalBatchId}: unknown line type ${l.type}`);
      if (![l.grossMinor, l.feeMinor, l.netMinor].every(Number.isSafeInteger)) {
        throw new SettlementImportError(`batch ${b.externalBatchId}: amounts must be whole minor units`);
      }
    }
  }
}

type Match = { matchStatus: SettlementMatchStatus; expectedMinor: number | null; orderPaymentId: string | null; refundPaymentId: string | null; orderId: string | null };

/** Read-only: what one line settles. `seen` holds the `type:txn` keys earlier in the same import. */
async function matchLine(tx: Tx, provider: string, line: SettlementLine, seen: Set<string>): Promise<Match> {
  const type: SettlementLineType = line.type ?? "payment";
  const none: Match = { matchStatus: "unmatched_in_serveos", expectedMinor: null, orderPaymentId: null, refundPaymentId: null, orderId: null };
  if (type === "fee") return { ...none, matchStatus: "fee_only" };
  if (type === "adjustment") return { ...none, matchStatus: "adjustment" };

  const key = `${type}:${line.processorTxnId}`;
  const [already] = await tx.select({ id: settlementLines.id }).from(settlementLines)
    .where(and(eq(settlementLines.provider, provider), eq(settlementLines.processorTxnId, line.processorTxnId), eq(settlementLines.type, type))).limit(1);
  const duplicate = seen.has(key) || Boolean(already);
  seen.add(key);

  let found: Match | null = null;
  if (type === "payment") {
    const [p] = await tx.select().from(orderPayments)
      .where(and(eq(orderPayments.gatewayProvider, provider), eq(orderPayments.processorTxnId, line.processorTxnId))).limit(1);
    if (p) found = { matchStatus: "matched", expectedMinor: toMinor(p.amount), orderPaymentId: p.id, refundPaymentId: null, orderId: p.orderId };
  } else {
    const [r] = await tx.select({ p: refundPayments, orderId: refunds.orderId }).from(refundPayments)
      .innerJoin(refunds, eq(refunds.id, refundPayments.refundId))
      .where(and(eq(refundPayments.gatewayProvider, provider), eq(refundPayments.processorTxnId, line.processorTxnId))).limit(1);
    if (r) found = { matchStatus: "matched", expectedMinor: -toMinor(r.p.amount), orderPaymentId: null, refundPaymentId: r.p.id, orderId: r.orderId };
  }
  if (!found) return duplicate ? { ...none, matchStatus: "duplicate" } : none;
  if (duplicate) return { ...found, matchStatus: "duplicate" };
  return ties(line.grossMinor, found.expectedMinor!) ? found : { ...found, matchStatus: "amount_mismatch" };
}

/**
 * Stores settlement batches for one tenant and matches their lines. A batch
 * already imported (same provider and batch id) is skipped, never rewritten.
 * Audited `settlement.imported` per batch.
 */
export async function importSettlement(
  actor: { tenantId: string; userId: string | null; fingerprint?: AuditFingerprint },
  provider: string,
  batches: SettlementBatch[],
): Promise<{ imported: number; skipped: number }> {
  validate(batches);
  return withTenant(actor.tenantId, async (tx) => {
    let imported = 0;
    let skipped = 0;
    const seen = new Set<string>();
    for (const b of batches) {
      const sum = (f: (l: SettlementLine) => number) => b.lines.reduce((n, l) => n + f(l), 0);
      const [row] = await tx.insert(settlementBatches).values({
        tenantId: actor.tenantId, provider, externalBatchId: b.externalBatchId, payoutDate: b.payoutDate, currency: b.currency,
        grossMinor: sum((l) => l.grossMinor), feeMinor: sum((l) => l.feeMinor), netMinor: sum((l) => l.netMinor),
        reportedNetMinor: b.reportedNetMinor ?? null, lineCount: b.lines.length, importedByUserId: actor.userId,
      }).onConflictDoNothing().returning();
      if (!row) { skipped += 1; continue; }

      const values = [];
      for (const l of b.lines) {
        const m = await matchLine(tx, provider, l, seen);
        values.push({
          tenantId: actor.tenantId, batchId: row.id, provider, processorTxnId: l.processorTxnId, type: l.type ?? "payment",
          grossMinor: l.grossMinor, feeMinor: l.feeMinor, netMinor: l.netMinor, ...m,
        });
      }
      if (values.length) await tx.insert(settlementLines).values(values);
      const counts: Record<string, number> = {};
      for (const v of values) counts[v.matchStatus] = (counts[v.matchStatus] ?? 0) + 1;
      await recordAuditEvent(
        { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
        {
          action: "settlement.imported", entityType: "settlement_batch", entityId: row.id,
          summary: `Settlement batch ${b.externalBatchId} (${provider}) imported: ${b.lines.length} lines, payout ${b.payoutDate}`,
          metadata: {
            provider, externalBatchId: b.externalBatchId, payoutDate: b.payoutDate, currency: b.currency, lineCount: b.lines.length,
            grossMinor: row.grossMinor, feeMinor: row.feeMinor, netMinor: row.netMinor, reportedNetMinor: row.reportedNetMinor, matchCounts: counts,
          },
          actorType: actor.userId ? "user" : "system",
        },
        tx,
      );
      imported += 1;
    }
    return { imported, skipped };
  });
}

export async function settlementLayer(
  tx: Tx, w: BusinessDayWindow, opts: { availability: SettlementAvailability; lagDays?: number },
): Promise<{ status: LayerStatus; exceptions: ExceptionDraft[]; totals: SettlementTotals }> {
  const lagDays = opts.lagDays ?? SETTLEMENT_LAG_DAYS;
  const a = opts.availability;
  const exceptions: ExceptionDraft[] = [];
  const totals: SettlementTotals = {
    provider: a.status === "not_connected" ? null : a.provider, ...(a.status === "unavailable" ? { reason: a.reason } : {}),
    batches: [], matchedLines: 0, unmatchedLines: 0, grossMinor: 0, feesMinor: 0, netMinor: 0,
    awaitingSettlement: { count: 0, minor: 0 }, lagDays,
  };

  const batches = await tx.select().from(settlementBatches).where(eq(settlementBatches.payoutDate, w.businessDate));
  const lines = batches.length ? await tx.select().from(settlementLines).where(inArray(settlementLines.batchId, batches.map((b) => b.id))) : [];
  for (const b of batches) {
    const own = lines.filter((l) => l.batchId === b.id);
    const lineNet = own.reduce((n, l) => n + l.netMinor, 0);
    totals.batches.push({ id: b.id, externalBatchId: b.externalBatchId, grossMinor: b.grossMinor, feeMinor: b.feeMinor, netMinor: b.netMinor, reportedNetMinor: b.reportedNetMinor });
    if (b.reportedNetMinor !== null && b.reportedNetMinor !== lineNet) {
      exceptions.push({
        layer: "settlement", type: "settlement_batch_net_mismatch", amountMinor: b.reportedNetMinor - lineNet,
        expectedMinor: lineNet, actualMinor: b.reportedNetMinor, detail: { batchId: b.id, externalBatchId: b.externalBatchId, provider: b.provider, key: b.id },
      });
    }
  }
  for (const l of lines) {
    totals.grossMinor += l.grossMinor;
    totals.feesMinor += l.feeMinor;
    totals.netMinor += l.netMinor;
    const base = {
      layer: "settlement" as const, settlementLineId: l.id, orderId: l.orderId, orderPaymentId: l.orderPaymentId,
    };
    const detail = { processorTxnId: l.processorTxnId, lineType: l.type, batchId: l.batchId, refundPaymentId: l.refundPaymentId, provider: l.provider };
    if (l.grossMinor - l.feeMinor !== l.netMinor) {
      exceptions.push({ ...base, type: "settlement_fee_gap", amountMinor: l.netMinor - (l.grossMinor - l.feeMinor), expectedMinor: l.grossMinor - l.feeMinor, actualMinor: l.netMinor, detail });
    }
    switch (l.matchStatus) {
      case "matched": totals.matchedLines += 1; break;
      case "unmatched_in_serveos":
        totals.unmatchedLines += 1;
        exceptions.push({ ...base, type: "settlement_unmatched_in_serveos", amountMinor: l.grossMinor, expectedMinor: 0, actualMinor: l.grossMinor, detail });
        break;
      case "amount_mismatch":
        totals.unmatchedLines += 1;
        exceptions.push({ ...base, type: "settlement_amount_mismatch", amountMinor: l.grossMinor - (l.expectedMinor ?? 0), expectedMinor: l.expectedMinor, actualMinor: l.grossMinor, detail });
        break;
      case "duplicate":
        totals.unmatchedLines += 1;
        exceptions.push({ ...base, type: "duplicate_settlement_line", amountMinor: l.grossMinor, detail });
        break;
      case "adjustment":
        exceptions.push({ ...base, type: "settlement_adjustment", amountMinor: l.netMinor, detail });
        break;
      case "fee_only": break;
    }
  }

  // Gateway tenders that should be in a payout by now, and today's still waiting.
  const settledKeys = async (rows: { gatewayProvider: string | null; processorTxnId: string | null }[]) => {
    const ids = rows.map((r) => r.processorTxnId!).filter(Boolean);
    if (!ids.length) return new Set<string>();
    const found = await tx.select({ provider: settlementLines.provider, txn: settlementLines.processorTxnId }).from(settlementLines)
      .where(and(inArray(settlementLines.processorTxnId, ids), eq(settlementLines.type, "payment")));
    return new Set(found.map((f) => `${f.provider}:${f.txn}`));
  };
  const gatewayTenders = (from: Date, to: Date) => tx.select().from(orderPayments).where(and(
    isNotNull(orderPayments.gatewayProvider), isNotNull(orderPayments.processorTxnId), eq(orderPayments.status, "captured"),
    gte(orderPayments.createdAt, from), lt(orderPayments.createdAt, to)));

  const today = await gatewayTenders(w.start, w.end);
  const todaySettled = await settledKeys(today);
  for (const p of today) {
    if (todaySettled.has(`${p.gatewayProvider}:${p.processorTxnId}`)) continue;
    totals.awaitingSettlement.count += 1;
    totals.awaitingSettlement.minor += toMinor(p.amount);
  }
  const due = await businessDayWindow(tx, previousDate(w.businessDate, lagDays), w.timeZone);
  const dueTenders = await gatewayTenders(due.start, due.end);
  if (a.status === "available") {
    const dueSettled = await settledKeys(dueTenders);
    for (const p of dueTenders) {
      if (dueSettled.has(`${p.gatewayProvider}:${p.processorTxnId}`)) continue;
      exceptions.push({
        layer: "settlement", type: "unsettled_tender", orderId: p.orderId, orderPaymentId: p.id,
        amountMinor: -toMinor(p.amount), expectedMinor: toMinor(p.amount), actualMinor: 0,
        detail: { processorTxnId: p.processorTxnId, provider: p.gatewayProvider, takenOn: due.businessDate, lagDays },
      });
    }
  }

  let status: LayerStatus;
  if (a.status === "available") status = exceptions.length ? "exceptions" : "balanced";
  else if (a.status === "unavailable") status = "unavailable";
  else if (batches.length === 0 && today.length === 0 && dueTenders.length === 0) status = "not_applicable";
  else {
    // Gateway money exists but no connection can report on it (disconnected since).
    status = "unavailable";
    totals.reason = "not_connected";
  }
  // A stored batch still raises its breaks whatever today's connection says.
  if (status !== "exceptions" && status !== "balanced" && exceptions.length) status = "exceptions";
  return { status, exceptions, totals };
}
