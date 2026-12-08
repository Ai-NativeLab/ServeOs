// Transaction reconciliation (#50). Design: the 2026-12-09 addendum of
// docs/ailab/specs/2026-07-24-payments-gateway-and-reconciliation-design.md
export { reconciliationRuns, reconciliationExceptions, type ReconciliationRun, type ReconciliationException, type ReconLayer, type LayerStatus, type RunStatus, type RunKind } from "./schema";
export { toMinor, formatMinor, ties, TIE_TOLERANCE_MINOR } from "./minor";
export { businessDayWindow, localDate, previousDate, type BusinessDayWindow } from "./business-day";
export { orderTenderLayer, type OrderTenderTotals } from "./order-tender";
export { exceptionFingerprint, type ExceptionDraft } from "./types";
export { cashDrawerLayer, type CashDrawerTotals, type DrawerRow } from "./cash-drawer";
export { settlementBatches, settlementLines, type SettlementBatchRow, type SettlementLineRow } from "./schema";
export { importSettlement, settlementLayer, SETTLEMENT_LAG_DAYS, SettlementImportError, type SettlementAvailability, type SettlementTotals } from "./settlement";
export {
  runDailyClose, resolveException, closeRun, verifyRunDigest, getRun, listRunsForDay, currentRunForDay, listRecentRuns, tenantToday,
  runScheduledDailyCloses,
  ReconciliationForbiddenError, DayClosedError, RunNotFoundError, RunNotOpenError, RunProvisionalError, UnresolvedExceptionsError,
  ResolutionNoteRequiredError, ExceptionNotFoundError, ExceptionAlreadyResolvedError,
  type ReconActor, type RunDailyCloseOptions,
} from "./daily-close";
