import { DomainError, type Locale } from "@/shared/errors";

/**
 * The balance a checkout or a till showed is no longer there — another
 * checkout spent it first, or points expired meanwhile. Nothing was written;
 * the page re-reads the balance.
 */
export class LoyaltyBalanceChangedError extends DomainError {
  readonly code = "loyalty_balance_changed";
  constructor() {
    super("Loyalty balance changed");
    this.name = "LoyaltyBalanceChangedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تغيّر رصيدك أثناء إتمام الطلب. راجع المبلغ وحاول مرة أخرى."
      : "Your balance changed while you were checking out. Check the amount and try again.";
  }
}

/** A balance cannot be used here: no programme, no verified phone, or no wallet. */
export class LoyaltyUnavailableError extends DomainError {
  readonly code = "loyalty_unavailable";
  constructor(public readonly detail: string) {
    super(`Loyalty unavailable: ${detail}`);
    this.name = "LoyaltyUnavailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لا يمكن استخدام الرصيد أو النقاط لهذا الطلب."
      : "Your credit or points can't be used for this order.";
  }
}

/** A dashboard or till input the service cannot store. `detail` is staff-facing English. */
export class LoyaltyValidationError extends DomainError {
  readonly code = "loyalty_invalid";
  constructor(public readonly detail: string) {
    super(`Invalid loyalty request: ${detail}`);
    this.name = "LoyaltyValidationError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `طلب غير صالح: ${this.detail}` : `Invalid request: ${this.detail}`;
  }
}

/**
 * A refund of a sale paid partly with credit or points must give that share
 * back to the same balance (spec §7). The expected amounts ride along so the
 * caller can show them.
 */
export class RefundLoyaltySplitError extends DomainError {
  readonly code = "refund_loyalty_split";
  constructor(public readonly expectedCredit: string, public readonly expectedPoints: string) {
    super(`This refund must return ${expectedCredit} to store credit and ${expectedPoints} to points`);
    this.name = "RefundLoyaltySplitError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `يجب إرجاع ${this.expectedCredit} إلى الرصيد و${this.expectedPoints} إلى النقاط في هذا الاسترداد.`
      : `This refund must return ${this.expectedCredit} to store credit and ${this.expectedPoints} to points.`;
  }
}
