import { pgTable, uuid, text, timestamp, date, bigint, integer, boolean, jsonb, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { tenants } from "@/server/tenancy/schema";

/**
 * Transaction reconciliation (#50). Design: the 2026-12-09 addendum (§B1–B8)
 * of `docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md`.
 *
 * Reconciliation READS orders, tenders, refunds, shifts and gateway rows and
 * WRITES ONLY these tables. All money here is integer minor units (bigint).
 */

export type ReconLayer = "order_tender" | "cash_drawer" | "settlement";
export type LayerStatus = "balanced" | "exceptions" | "not_applicable" | "unavailable";
export type RunStatus = "open" | "superseded" | "closed";
export type RunKind = "daily_close" | "correction";

/**
 * One execution of the daily close for one tenant and one business day.
 *
 * A run is a snapshot: re-running an open day marks the previous open run
 * `superseded` and writes a new row. A `closed` run is immutable — a trigger
 * (hand-appended in the migration) refuses any UPDATE of it — and a later
 * look at the same day is a `correction` run that names it.
 */
export const reconciliationRuns = pgTable("reconciliation_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  businessDate: date("business_date", { mode: "string" }).notNull(),
  timezone: text("timezone").notNull(),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
  windowEnd: timestamp("window_end", { withTimezone: true }).notNull(),
  kind: text("kind").$type<RunKind>().notNull().default("daily_close"),
  status: text("status").$type<RunStatus>().notNull().default("open"),
  /** Run before its day ended: numbers can still move; it cannot be closed. */
  provisional: boolean("provisional").notNull().default(false),
  /** A `correction` names the closed run it corrects, and says why. */
  correctsRunId: uuid("corrects_run_id"),
  correctionReason: text("correction_reason"),
  layerStatus: jsonb("layer_status").$type<Record<ReconLayer, LayerStatus>>().notNull(),
  /** Totals by channel and method, refunds by method, outside the till, drawer rows, settlement summary. */
  totals: jsonb("totals").$type<Record<string, unknown>>().notNull(),
  expectedCashMinor: bigint("expected_cash_minor", { mode: "number" }).notNull().default(0),
  countedCashMinor: bigint("counted_cash_minor", { mode: "number" }).notNull().default(0),
  varianceMinor: bigint("variance_minor", { mode: "number" }).notNull().default(0),
  matchedLines: integer("matched_lines").notNull().default(0),
  unmatchedLines: integer("unmatched_lines").notNull().default(0),
  feesMinor: bigint("fees_minor", { mode: "number" }).notNull().default(0),
  exceptionCount: integer("exception_count").notNull().default(0),
  /** Null for a scheduled run (the system). */
  runByUserId: uuid("run_by_user_id"),
  closedByUserId: uuid("closed_by_user_id"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  /** SHA-256 over the canonical run snapshot and its exceptions, taken at close. */
  digest: text("digest"),
  /** The `reconciliation.day_closed` audit event the digest was anchored into. */
  auditEventId: uuid("audit_event_id"),
  auditSeq: integer("audit_seq"),
  auditEntryHash: text("audit_entry_hash"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("reconciliation_runs_kind", sql`${t.kind} in ('daily_close','correction')`),
  check("reconciliation_runs_status", sql`${t.status} in ('open','superseded','closed')`),
  check("reconciliation_runs_correction", sql`(${t.kind} = 'correction') = (${t.correctsRunId} is not null)`),
  index("reconciliation_runs_tenant_day").on(t.tenantId, t.businessDate),
  // One live (open) run per day, and one closed daily close per day.
  uniqueIndex("reconciliation_runs_one_open").on(t.tenantId, t.businessDate).where(sql`status = 'open'`),
  uniqueIndex("reconciliation_runs_one_close").on(t.tenantId, t.businessDate).where(sql`status = 'closed' and kind = 'daily_close'`),
]);

/**
 * Everything that did not tie out — what a manager works through. Never
 * deleted; resolved with a note. Links are plain uuids, not foreign keys, so
 * reconciliation history outlives the rows it points at.
 */
export const reconciliationExceptions = pgTable("reconciliation_exceptions", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  runId: uuid("run_id").notNull().references(() => reconciliationRuns.id, { onDelete: "cascade" }),
  layer: text("layer").$type<ReconLayer>().notNull(),
  type: text("type").notNull(),
  /** Stable key (layer, type, links): carries a resolution onto the same break in a re-run. */
  fingerprint: text("fingerprint").notNull(),
  /** Signed: actual − expected. */
  amountMinor: bigint("amount_minor", { mode: "number" }).notNull().default(0),
  expectedMinor: bigint("expected_minor", { mode: "number" }),
  actualMinor: bigint("actual_minor", { mode: "number" }),
  orderId: uuid("order_id"),
  orderPaymentId: uuid("order_payment_id"),
  refundId: uuid("refund_id"),
  shiftId: uuid("shift_id"),
  settlementLineId: uuid("settlement_line_id"),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  resolvedByUserId: uuid("resolved_by_user_id"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolutionNote: text("resolution_note"),
  /** Set when the resolution was carried from the same break in a superseded run. */
  carriedFromExceptionId: uuid("carried_from_exception_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("reconciliation_exceptions_layer", sql`${t.layer} in ('order_tender','cash_drawer','settlement')`),
  uniqueIndex("reconciliation_exceptions_run_fingerprint").on(t.runId, t.fingerprint),
  index("reconciliation_exceptions_run").on(t.runId),
]);

export type ReconciliationRun = typeof reconciliationRuns.$inferSelect;
export type ReconciliationException = typeof reconciliationExceptions.$inferSelect;

export type SettlementLineType = "payment" | "refund" | "fee" | "adjustment";
export type SettlementMatchStatus = "matched" | "unmatched_in_serveos" | "amount_mismatch" | "fee_only" | "adjustment" | "duplicate";

/**
 * One payout the gateway reports (design Part B, canonical name). Imported once
 * per `(tenant, provider, external_batch_id)`; append-only — matching happens
 * at import and is never rewritten.
 */
export const settlementBatches = pgTable("settlement_batches", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  externalBatchId: text("external_batch_id").notNull(),
  payoutDate: date("payout_date", { mode: "string" }).notNull(),
  currency: text("currency").notNull(),
  /** Σ over the lines, minor units. */
  grossMinor: bigint("gross_minor", { mode: "number" }).notNull(),
  feeMinor: bigint("fee_minor", { mode: "number" }).notNull(),
  netMinor: bigint("net_minor", { mode: "number" }).notNull(),
  /** The bank credit the provider itself reports for the batch, when it does. */
  reportedNetMinor: bigint("reported_net_minor", { mode: "number" }),
  lineCount: integer("line_count").notNull(),
  importedByUserId: uuid("imported_by_user_id"),
  fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("settlement_batches_external").on(t.tenantId, t.provider, t.externalBatchId),
  index("settlement_batches_payout").on(t.tenantId, t.payoutDate),
]);

/** One transaction a payout claims to settle, matched to a tender or refund by `processor_txn_id`. Signed: a refund's gross is negative; net = gross − fee. */
export const settlementLines = pgTable("settlement_lines", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: uuid("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  batchId: uuid("batch_id").notNull().references(() => settlementBatches.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  processorTxnId: text("processor_txn_id").notNull(),
  type: text("type").$type<SettlementLineType>().notNull(),
  grossMinor: bigint("gross_minor", { mode: "number" }).notNull(),
  feeMinor: bigint("fee_minor", { mode: "number" }).notNull(),
  netMinor: bigint("net_minor", { mode: "number" }).notNull(),
  matchStatus: text("match_status").$type<SettlementMatchStatus>().notNull(),
  /** What ServeOS recorded for the matched row (tender amount, or the refund amount negated). */
  expectedMinor: bigint("expected_minor", { mode: "number" }),
  orderPaymentId: uuid("order_payment_id"),
  refundPaymentId: uuid("refund_payment_id"),
  orderId: uuid("order_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("settlement_lines_type", sql`${t.type} in ('payment','refund','fee','adjustment')`),
  index("settlement_lines_txn").on(t.tenantId, t.provider, t.processorTxnId),
  index("settlement_lines_batch").on(t.batchId),
]);

export type SettlementBatchRow = typeof settlementBatches.$inferSelect;
export type SettlementLineRow = typeof settlementLines.$inferSelect;
