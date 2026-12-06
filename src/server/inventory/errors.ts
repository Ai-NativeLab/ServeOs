import { DomainError, type Locale } from "@/shared/errors";

// A retail shortfall reuses the existing typed error rather than declaring a
// parallel one, so retail's failure surface stays byte-identical to the flat
// integer counter it replaces.
export { OutOfStockError } from "@/server/ordering/errors";

/**
 * Raised when a quantity cannot be converted: either across dimensions
 * (`g` → `ml`, since density is not modelled) or from a unit that is not
 * stockable at all (P4's sellable `m`/`m2`/`bf` live in the same platform enum).
 */
export class DimensionalUomError extends DomainError {
  readonly code = "dimensional_uom";
  constructor(readonly from: string, readonly to: string) {
    super(`Cannot convert ${from} to ${to}: different dimensions`);
    this.name = "DimensionalUomError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا يمكن تحويل وحدات القياس المختلفة" : "These units of measure can't be converted to each other";
  }
}

/**
 * Raised when inventory configuration is incomplete in a way that makes a
 * deduction impossible — a link pointing at a missing recipe or item. This is a
 * misconfiguration, not a stock shortage, so it must not be mistaken for
 * `OutOfStockError`.
 */
export class InventoryConfigError extends DomainError {
  readonly code = "inventory_config";
  constructor(readonly detail: string) { super(`Inventory misconfigured: ${detail}`); this.name = "InventoryConfigError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "إعداد المخزون غير مكتمل" : "Inventory isn't fully configured for this item";
  }
}

/**
 * Raised when a stock count sheet cannot be saved or completed as posted. This
 * is operator feedback, not a misconfiguration, so it carries its own wording
 * instead of borrowing `InventoryConfigError`'s "isn't fully configured".
 */
export type StockCountInputReason =
  | "invalid_quantity" | "whole_units" | "too_many_decimals" | "quantity_too_large"
  | "nothing_counted" | "not_open" | "cancelled" | "not_found" | "location_not_found" | "unknown_item"
  | "unreadable_sheet" | "changed_since_review";

export class StockCountInputError extends DomainError {
  readonly code = "stock_count_input";
  /** `itemName` names the offending line where the reason is about one quantity. */
  constructor(readonly reason: StockCountInputReason, readonly itemName?: string) {
    super(`Stock count rejected: ${reason}`);
    this.name = "StockCountInputError";
  }
  messageFor(locale: Locale): string {
    const ar = locale === "ar";
    const item = this.itemName ? `${this.itemName}: ` : "";
    switch (this.reason) {
      case "nothing_counted":
        return ar ? "أدخل كمية مجرودة واحدة على الأقل قبل إنهاء الجرد" : "Enter at least one counted quantity before completing the count";
      case "not_open":
        return ar ? "تم إنهاء هذا الجرد بالفعل" : "This count has already been completed";
      case "cancelled":
        return ar ? "تم إلغاء هذا الجرد" : "This count was cancelled";
      case "location_not_found":
        return ar ? "اختر مكان التخزين المراد جرده" : "Choose the storage location to count";
      case "unknown_item":
        return ar ? "أحد الأصناف في الجرد غير موجود" : "One of the items on this count no longer exists";
      case "unreadable_sheet":
        return ar ? "تعذّرت قراءة ورقة الجرد. أعد تحميل الصفحة وحاول مرة أخرى." : "That count sheet could not be read. Reload the page and try again.";
      case "not_found":
        return ar ? "الجرد غير موجود" : "Stock count not found";
      case "invalid_quantity":
        return ar ? "الكميات المجرودة يجب أن تكون أرقامًا لا تقل عن صفر" : "Counted quantities must be numbers of zero or more";
      case "whole_units":
        return ar ? `${item}هذا الصنف يُجرد بوحدات كاملة فقط` : `${item}this item is counted in whole units, so enter a whole number`;
      case "too_many_decimals":
        return ar ? `${item}ثلاث خانات عشرية كحد أقصى` : `${item}enter at most 3 decimal places`;
      case "quantity_too_large":
        return ar ? `${item}الكمية أكبر من الحد المسموح به` : `${item}that quantity is larger than a count can record`;
      case "changed_since_review":
        return ar
          ? "تغيّر هذا الجرد بعد مراجعتك للملخص. راجع الملخص مرة أخرى قبل الإنهاء."
          : "This count changed after you reviewed the summary. Review it again before completing.";
    }
  }
}

/** A count line as it stands now, sent back with a refusal so the screen can show the fresh figures. */
export type CountLineState = {
  itemId: string; nameEn: string; systemQty: number; countedQty: number | null;
  version: number; movementQty: number; acknowledgedMovementQty: number | null;
};

const namesOf = (lines: CountLineState[]): string => {
  const names = lines.slice(0, 3).map((l) => l.nameEn).join(", ");
  return lines.length > 3 ? `${names} and ${lines.length - 3} more` : names;
};

/**
 * Raised when a save names a line version that is no longer current: someone
 * else saved that line after this sheet was loaded. The save is refused whole —
 * silently overwriting a colleague's figure is how a counted shelf goes missing
 * — and `lines` carries their figures for the screen to show.
 */
export class StockCountConflictError extends DomainError {
  readonly code = "stock_count_conflict";
  constructor(readonly lines: CountLineState[]) {
    super(`Stock count save conflicts on ${lines.length} line(s)`);
    this.name = "StockCountConflictError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `قام شخص آخر بتعديل ${namesOf(this.lines)} أثناء الجرد. لم يُحفظ شيء، والأرقام المعروضة الآن هي أرقامه. راجعها ثم احفظ مرة أخرى.`
      : `Someone else changed ${namesOf(this.lines)} while you were counting. Nothing was saved; their figures are now shown. Check them, then save again.`;
  }
}

/**
 * Raised when counted lines have stock movement since their snapshot that
 * nobody has dealt with. Completion posts `counted − snapshot`; whether that is
 * right depends on whether the shelf was counted before or after the stock
 * moved, which only the person counting knows — so each such line must be
 * recounted or its movement explicitly acknowledged first.
 */
export class StockCountMovementError extends DomainError {
  readonly code = "stock_count_movement";
  constructor(readonly lines: CountLineState[]) {
    super(`Stock moved on ${lines.length} counted line(s) since their snapshot`);
    this.name = "StockCountMovementError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `تحرّك المخزون لـ ${namesOf(this.lines)} بعد أخذ رقم النظام. أعد جرد كل صنف أو أكّد الحركة قبل إنهاء الجرد.`
      : `Stock moved for ${namesOf(this.lines)} after the system figure was taken. Recount each one, or acknowledge the movement, before completing the count.`;
  }
}
