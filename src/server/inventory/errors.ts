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
export class StockCountInputError extends DomainError {
  readonly code = "stock_count_input";
  constructor(readonly reason: "invalid_quantity" | "nothing_counted" | "not_open" | "not_found" | "location_not_found" | "unknown_item" | "unreadable_sheet") {
    super(`Stock count rejected: ${reason}`);
    this.name = "StockCountInputError";
  }
  messageFor(locale: Locale): string {
    const ar = locale === "ar";
    switch (this.reason) {
      case "nothing_counted":
        return ar ? "أدخل كمية مجرودة واحدة على الأقل قبل إنهاء الجرد" : "Enter at least one counted quantity before completing the count";
      case "not_open":
        return ar ? "تم إنهاء هذا الجرد بالفعل" : "This count has already been completed";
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
    }
  }
}
