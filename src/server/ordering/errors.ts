import { DomainError, type Locale } from "@/shared/errors";
import type { OrderDetail } from "./schema";

export class OrderValidationError extends DomainError {
  readonly code = "order_validation";
  constructor(public readonly detail: string) {
    super(`Order validation failed: ${detail}`);
    this.name = "OrderValidationError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "تعذّر إتمام الطلب، يرجى مراجعة عناصر السلة" : "We couldn't place the order — please review your cart";
  }
}

/**
 * P3/#185: prescription refusals must say what to DO — the generic
 * OrderValidationError copy ("review your cart") names neither prescriptions
 * nor a remedy, which left customers at a dead end (#187 review). The reason
 * also reaches the client as part of a distinct `code` so checkout can react
 * (show the upload field, clear a consumed upload id).
 */
export class PrescriptionRequiredError extends DomainError {
  readonly code = "rx_required";
  constructor(public readonly reason: "sign_in" | "upload" | "reupload") {
    super(`Prescription required: ${reason}`);
    this.name = "PrescriptionRequiredError";
  }
  messageFor(locale: Locale): string {
    switch (this.reason) {
      case "sign_in":
        return locale === "ar"
          ? "سلتك تحتوي على أدوية بوصفة طبية — يرجى تسجيل الدخول أولاً ثم رفع صورة الوصفة"
          : "Your cart contains prescription items — please sign in, then upload a photo of your prescription";
      case "reupload":
        return locale === "ar"
          ? "لم تعد هذه الوصفة صالحة للاستخدام — يرجى رفع صورة جديدة منها والمحاولة مرة أخرى"
          : "That prescription can no longer be used — please upload a new photo of it and try again";
      case "upload":
        return locale === "ar"
          ? "سلتك تحتوي على أدوية بوصفة طبية — يرجى رفع صورة الوصفة لإتمام الطلب"
          : "Your cart contains prescription items — please upload a photo of your prescription to place the order";
    }
  }
}

export class InvalidPhoneError extends DomainError {
  readonly code = "invalid_phone";
  constructor(public readonly country: string) {
    super(`Invalid mobile phone number for country: ${country}`);
    this.name = "InvalidPhoneError";
  }
  messageFor(locale: Locale): string {
    if (this.country === "SA") {
      return locale === "ar"
        ? "يرجى إدخال رقم جوال سعودي صحيح (مثال: 05XXXXXXXX)"
        : "Please enter a valid Saudi mobile number (e.g. 05XXXXXXXX)";
    }
    return locale === "ar"
      ? "يرجى إدخال رقم هاتف مصري صحيح (مثال: 01XXXXXXXXX)"
      : "Please enter a valid Egyptian mobile number (e.g. 01XXXXXXXXX)";
  }
}

export class BranchNotAcceptingOrdersError extends DomainError {
  readonly code = "branch_not_accepting_orders";
  constructor() { super("Branch is not accepting orders"); this.name = "BranchNotAcceptingOrdersError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هذا الفرع لا يستقبل الطلب حالياً" : "This branch isn't accepting orders right now";
  }
}

export class AreaNotDeliverableError extends DomainError {
  readonly code = "area_not_deliverable";
  constructor() { super("Delivery area not available"); this.name = "AreaNotDeliverableError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "منطقة التوصيل غير متاحة" : "This delivery area isn't available";
  }
}

export class MinimumOrderNotMetError extends DomainError {
  readonly code = "minimum_order_not_met";
  constructor(public readonly minimum: string) { super(`Minimum order is ${minimum}`); this.name = "MinimumOrderNotMetError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `الحد الأدنى للطلب هو ${this.minimum}` : `The minimum order for this area is ${this.minimum}`;
  }
}

export class InvalidTransitionError extends DomainError {
  readonly code = "invalid_transition";
  constructor(public readonly from: string, public readonly to: string) {
    super(`Invalid transition ${from} → ${to}`); this.name = "InvalidTransitionError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `لا يمكن تغيير الحالة من ${this.from} إلى ${this.to}` : `Can't change status from ${this.from} to ${this.to}`;
  }
}

/**
 * The transition itself is legal — the money isn't. An offline payment still
 * awaiting verification must not hand over goods: the order may enter the
 * kitchen, but ready/out_for_delivery/completed are refused until the payment
 * is resolved in the payments queue (#165). Distinct from InvalidTransitionError
 * so the UI can say "resolve the payment" instead of "impossible move".
 */
export class PaymentNotVerifiedError extends DomainError {
  readonly code = "payment_not_verified";
  constructor(public readonly attemptedStatus: string) {
    super(`Payment unverified — order cannot advance to ${attemptedStatus}`);
    this.name = "PaymentNotVerifiedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لم يتم تأكيد الدفع بعد — راجع قائمة المدفوعات قبل تسليم الطلب"
      : "Payment unverified — resolve it in the payments queue before handing over";
  }
}

export class OrderNotFoundError extends DomainError {
  readonly code = "order_not_found";
  constructor() { super("Order not found"); this.name = "OrderNotFoundError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "الطلب غير موجود" : "Order not found";
  }
}

export class InvalidScheduleError extends DomainError {
  readonly code = "invalid_schedule";
  constructor(public readonly detail: "unparseable" | "too_soon" | "too_far" | "closed_at_time") {
    super(`Invalid schedule: ${detail}`);
    this.name = "InvalidScheduleError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "هذا الموعد غير متاح — يرجى اختيار وقت آخر"
      : "That time isn't available — please pick another time";
  }
}

export class OutOfStockError extends DomainError {
  readonly code = "out_of_stock";
  constructor(readonly productNameEn: string, readonly productNameAr: string) {
    super(`Out of stock: ${productNameEn}`);
    this.name = "OutOfStockError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `"${this.productNameAr}" غير متوفر بالكمية المطلوبة` : `"${this.productNameEn}" doesn't have enough stock`;
  }
}

/**
 * The client displayed a total that does not match what the server computes
 * from live prices. A register must fail loudly rather than quietly charge a
 * different amount, so this aborts the sale.
 */
export class TotalMismatchError extends Error {
  constructor(public readonly expected: number, public readonly actual: number) {
    super(`Total mismatch: client showed ${expected}, server computed ${actual}`);
    this.name = "TotalMismatchError";
  }
}

/** G7 bulk status change: more orders selected than one request will process. */
export class BulkLimitExceededError extends DomainError {
  readonly code = "bulk_limit_exceeded";
  constructor(public readonly limit: number, public readonly requested: number) {
    super(`Bulk action over the limit: ${requested} > ${limit}`);
    this.name = "BulkLimitExceededError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `يمكن تحديث ${this.limit} طلب كحد أقصى في المرة الواحدة — تم تحديد ${this.requested}`
      : `At most ${this.limit} orders can be updated at once — ${this.requested} were selected`;
  }
}

/** G7 staff notes: the note text (or its author) is not acceptable. */
export class OrderNoteInvalidError extends DomainError {
  readonly code = "order_note_invalid";
  constructor(public readonly detail: "empty" | "too_long" | "unknown_author") {
    super(`Invalid order note: ${detail}`);
    this.name = "OrderNoteInvalidError";
  }
  messageFor(locale: Locale): string {
    switch (this.detail) {
      case "empty":
        return locale === "ar" ? "اكتب الملاحظة أولاً" : "Write the note first";
      case "too_long":
        return locale === "ar" ? "الملاحظة طويلة جداً (الحد الأقصى 2000 حرف)" : "That note is too long (2000 characters at most)";
      case "unknown_author":
        return locale === "ar" ? "تعذّر حفظ الملاحظة — سجّل الدخول مرة أخرى" : "Couldn't save the note — sign in again";
    }
  }
}

/** G7 assignment: the chosen assignee is not an active order-handling user of this tenant. */
export class OrderAssigneeInvalidError extends DomainError {
  readonly code = "order_assignee_invalid";
  constructor() { super("Order assignee is not an active staff member of this tenant"); this.name = "OrderAssigneeInvalidError"; }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لا يمكن إسناد الطلب إلى هذا المستخدم — اختر أحد أعضاء الفريق النشطين"
      : "This order can't be assigned to that user — pick an active team member";
  }
}

/**
 * G7: an order edit was refused by a rule, not by bad input. One class with a
 * `reason` rather than seven classes: the UI shows the message and the edit
 * screen uses the same reasons to explain up front what is locked.
 * Spec: docs/moai/specs/2026-12-07-order-operations-design.md §8.
 */
export type OrderEditRefusal =
  | "status_content"      // items / area / fulfilment type, but the order is past `pending`
  | "status_details"      // address / note, but the order has left or is finished
  | "pos_sale"            // a POS sale is corrected at the till, never edited here
  | "payment_confirmed"   // payment taken — the total may not change
  | "fiscal_issued"       // a live ETA document lists these lines
  | "prescription"        // a pharmacist reviewed a script against this basket
  | "empty";              // an edit may not remove the last item

export class OrderNotEditableError extends DomainError {
  readonly code = "order_not_editable";
  constructor(public readonly reason: OrderEditRefusal) {
    super(`Order cannot be edited: ${reason}`);
    this.name = "OrderNotEditableError";
  }
  messageFor(locale: Locale): string {
    const ar = locale === "ar";
    switch (this.reason) {
      case "status_content":
        return ar
          ? "يمكن تعديل الأصناف ومنطقة التوصيل وطريقة الاستلام قبل تأكيد الطلب فقط"
          : "Items, delivery area and fulfilment type can only be changed before the order is confirmed";
      case "status_details":
        return ar
          ? "لا يمكن تعديل العنوان أو الملاحظة بعد خروج الطلب أو إغلاقه"
          : "The address and note can't be changed once the order has left or is closed";
      case "pos_sale":
        return ar
          ? "مبيعات نقطة البيع لا تُعدَّل من هنا — استخدم الاسترجاع من الكاشير"
          : "A POS sale can't be edited here — use a refund at the till";
      case "payment_confirmed":
        return ar
          ? "تم تأكيد الدفع لهذا الطلب — لا يمكن إجراء تعديل يغيّر الإجمالي"
          : "Payment is already confirmed for this order — it can't be edited in a way that changes the total";
      case "fiscal_issued":
        return ar
          ? "صدر مستند ضريبي لهذا الطلب — لا يمكن تعديل الأصناف أو التوصيل"
          : "A tax document has been issued for this order — its items and delivery can't be changed";
      case "prescription":
        return ar
          ? "هذا الطلب مرتبط بوصفة طبية — لا يمكن تعديل أصنافه"
          : "This order is tied to a prescription — its items can't be changed";
      case "empty":
        return ar
          ? "لا يمكن حذف كل الأصناف — ألغِ الطلب بدلاً من ذلك"
          : "An order can't be left with no items — cancel it instead";
    }
  }
}

/**
 * #227 review: a POS sale's status is not the dashboard's to change. A till
 * sale sits in `pending` forever, so a dashboard cancel or reject would pass
 * the state machine and restock it — with no void, no tender reversal and no
 * receipt. It is reversed only through the POS refund and void flows.
 */
export class PosSaleNotReversibleHereError extends DomainError {
  readonly code = "pos_sale_not_reversible_here";
  constructor() { super("A POS sale is reversed only at the till"); this.name = "PosSaleNotReversibleHereError"; }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "مبيعات نقطة البيع لا تُغيَّر من هنا — استخدم الاسترجاع أو الإلغاء من الكاشير"
      : "A POS sale can't be changed from here — refund or void it at the till";
  }
}

/**
 * #227 review: the order changed after the edit screen was loaded (another
 * edit, a status change, a payment). Saving would overwrite a change the
 * editor never saw, so the save is refused and the fresh order handed back.
 */
export class OrderEditConflictError extends DomainError {
  readonly code = "order_edit_conflict";
  constructor(public readonly current: OrderDetail) {
    super("Order changed since the edit screen was loaded");
    this.name = "OrderEditConflictError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تغيّر هذا الطلب منذ فتحت صفحة التعديل — تم تحميل أحدث نسخة، راجعها وأعد التعديل"
      : "This order has changed since you opened it — the latest version is loaded; review it and make your change again";
  }
}
