import { DomainError, type Locale } from "@/shared/errors";

/**
 * Operator feedback from the daily close (#50). DomainErrors, so a dashboard
 * action returns the message as a toast instead of hitting an error boundary.
 */
abstract class ReconciliationError extends DomainError {
  constructor(private readonly en: string, private readonly ar: string) {
    super(en);
    this.name = new.target.name;
  }
  messageFor(locale: Locale): string { return locale === "ar" ? this.ar : this.en; }
}

export class ReconciliationForbiddenError extends ReconciliationError {
  readonly code = "reconciliation_forbidden";
  constructor() { super("Reconciliation needs the reconciliation:manage permission (owner or manager).", "التسوية تتطلب صلاحية المالك أو المدير."); }
}
export class DayClosedError extends ReconciliationError {
  readonly code = "reconciliation_day_closed";
  constructor(public readonly closedRunId: string) { super("This day is closed. Run a correction and say why.", "هذا اليوم مُغلق. شغّل تصحيحًا واذكر السبب."); }
}
export class RunNotFoundError extends ReconciliationError {
  readonly code = "reconciliation_run_not_found";
  constructor() { super("Reconciliation run not found.", "لم يتم العثور على عملية التسوية."); }
}
export class RunNotOpenError extends ReconciliationError {
  readonly code = "reconciliation_run_not_open";
  constructor(public readonly status: string) {
    super(`This run is ${status}; only the open run of a day can change.`, "هذه التسوية لم تعد مفتوحة؛ يمكن تعديل التسوية المفتوحة لليوم فقط.");
  }
}
export class RunProvisionalError extends ReconciliationError {
  readonly code = "reconciliation_run_provisional";
  constructor() { super("This run was taken before the day ended. Run the day again, then close it.", "تمت هذه التسوية قبل انتهاء اليوم. أعد تشغيلها ثم أغلق اليوم."); }
}
export class UnresolvedExceptionsError extends ReconciliationError {
  readonly code = "reconciliation_unresolved_exceptions";
  constructor(public readonly count: number) {
    super(`${count} exception(s) still need a resolution note before the day can close.`, `${count} من الاستثناءات تحتاج إلى ملاحظة حل قبل إغلاق اليوم.`);
  }
}
export class ResolutionNoteRequiredError extends ReconciliationError {
  readonly code = "reconciliation_note_required";
  constructor() { super("A resolution needs a note (1–2000 characters).", "الحل يتطلب ملاحظة (من 1 إلى 2000 حرف)."); }
}
export class ExceptionNotFoundError extends ReconciliationError {
  readonly code = "reconciliation_exception_not_found";
  constructor() { super("Exception not found.", "لم يتم العثور على الاستثناء."); }
}
export class ExceptionAlreadyResolvedError extends ReconciliationError {
  readonly code = "reconciliation_exception_resolved";
  constructor() { super("This exception is already resolved.", "تم حل هذا الاستثناء بالفعل."); }
}
