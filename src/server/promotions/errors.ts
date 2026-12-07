import { DomainError, type Locale } from "@/shared/errors";

export class PromotionNotFoundError extends DomainError {
  readonly code = "promotion_not_found";
  constructor() {
    super("Promotion not found");
    this.name = "PromotionNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "العرض غير موجود" : "Promotion not found";
  }
}

/** A dashboard input the service cannot store. `detail` is staff-facing English. */
export class PromotionValidationError extends DomainError {
  readonly code = "promotion_invalid";
  constructor(public readonly detail: string) {
    super(`Invalid promotion: ${detail}`);
    this.name = "PromotionValidationError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `بيانات العرض غير صالحة: ${this.detail}` : `Invalid promotion: ${this.detail}`;
  }
}

export class DuplicateCouponCodeError extends DomainError {
  readonly code = "coupon_code_taken";
  constructor(public readonly couponCode: string) {
    super(`Coupon code ${couponCode} is already in use`);
    this.name = "DuplicateCouponCodeError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `الكود ${this.couponCode} مستخدم بالفعل` : `The code ${this.couponCode} is already in use`;
  }
}

/** Why a shopper's code was refused (spec §11). */
export type CouponRejection = "invalid" | "expired" | "not_started" | "exhausted" | "not_applicable" | "minimum_not_met";

const COUPON_MESSAGES: Record<CouponRejection, { en: string; ar: string }> = {
  invalid: { en: "That code isn't valid.", ar: "هذا الكود غير صالح." },
  expired: { en: "That code has expired.", ar: "انتهت صلاحية هذا الكود." },
  not_started: { en: "That code isn't active yet.", ar: "هذا الكود لم يبدأ بعد." },
  exhausted: { en: "That code has already been used up.", ar: "تم استخدام هذا الكود بالكامل." },
  not_applicable: { en: "That code doesn't apply to this order.", ar: "هذا الكود لا ينطبق على هذا الطلب." },
  minimum_not_met: { en: "Your order hasn't reached this code's minimum yet.", ar: "طلبك لم يصل بعد للحد الأدنى لهذا الكود." },
};

/**
 * A coupon refused at placement. The code (`coupon_<reason>`) is what the
 * storefront keys its dictionary on; `minSubtotal` rides along for the
 * minimum-not-met message.
 */
export class CouponRejectedError extends DomainError {
  readonly code: string;
  constructor(public readonly reason: CouponRejection, public readonly minSubtotal?: string) {
    super(`Coupon refused: ${reason}`);
    this.name = "CouponRejectedError";
    this.code = `coupon_${reason}`;
  }
  messageFor(locale: Locale): string {
    const m = COUPON_MESSAGES[this.reason];
    const base = locale === "ar" ? m.ar : m.en;
    if (this.reason === "minimum_not_met" && this.minSubtotal) {
      return locale === "ar" ? `${base} (الحد الأدنى ${this.minSubtotal})` : `${base} (minimum ${this.minSubtotal})`;
    }
    return base;
  }
}

/**
 * The discount the client showed differs from the server's — an offer ended
 * or started, or a limit was reached, between render and placement. Refused
 * before anything is written, so nobody is charged a discount they did not see.
 */
export class PromotionChangedError extends DomainError {
  readonly code = "promotion_changed";
  constructor(public readonly expected: number, public readonly actual: number) {
    super(`Promotion discount changed: expected ${expected}, now ${actual}`);
    this.name = "PromotionChangedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تغيّرت العروض المطبّقة على طلبك — راجع الإجمالي المحدّث ثم أكّد الطلب"
      : "The offers on your order changed — review the updated total and place the order again";
  }
}
