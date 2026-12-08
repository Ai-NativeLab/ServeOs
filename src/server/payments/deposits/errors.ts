import { DomainError, type Locale } from "@/shared/errors";

/** A deposit applies to this order, so it cannot be paid in cash on delivery (design §3). */
export class DepositPaymentMethodError extends DomainError {
  readonly code = "deposit_method_required";
  constructor() {
    super("A deposit applies to this order; pay it online or by transfer");
    this.name = "DepositPaymentMethodError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "يتطلب هذا الطلب دفع عربون مقدماً — ادفعه بالبطاقة أو المحفظة أو بالتحويل، ثم ادفع الباقي عند الاستلام."
      : "This order needs a deposit up front — pay it by card, wallet or transfer, and the rest on delivery or pickup.";
  }
}

/** A deposit order still owes its balance, so it cannot be completed or marked paid without recording it (design §4). */
export class BalanceDueError extends DomainError {
  readonly code = "balance_due";
  constructor(readonly balance: string) {
    super(`A balance of ${balance} is still due on this order`);
    this.name = "BalanceDueError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `ما زال على هذا الطلب مبلغ ${this.balance} مستحق. سجّل تحصيل الباقي أولاً.`
      : `This order still has ${this.balance} due. Record the balance first.`;
  }
}

/** Recording a balance on an order that has none to record (not a deposit order, deposit not confirmed, already paid, closed). */
export class BalanceNotRecordableError extends DomainError {
  readonly code = "balance_not_recordable";
  constructor(readonly reason: "not_deposit" | "deposit_unconfirmed" | "already_paid" | "closed" | "method_invalid" | "reference_required") {
    super(`Balance cannot be recorded: ${reason}`);
    this.name = "BalanceNotRecordableError";
  }
  messageFor(locale: Locale): string {
    const en = {
      not_deposit: "This order has no deposit, so there is no balance to record.",
      deposit_unconfirmed: "The deposit on this order is not confirmed yet.",
      already_paid: "This order is already paid in full.",
      closed: "This order is cancelled or rejected.",
      method_invalid: "Choose how the balance was collected: by the courier, by bank transfer, on the card terminal, or other. Cash at the counter is taken at the till.",
      reference_required: "Add a reference for this payment — the courier's name, or the transfer or terminal slip number.",
    }[this.reason];
    const ar = {
      not_deposit: "لا يوجد عربون على هذا الطلب، فلا يوجد باقٍ لتسجيله.",
      deposit_unconfirmed: "لم يتم تأكيد العربون على هذا الطلب بعد.",
      already_paid: "تم دفع هذا الطلب بالكامل.",
      closed: "هذا الطلب ملغى أو مرفوض.",
      method_invalid: "اختر طريقة تحصيل الباقي: عن طريق المندوب، أو بتحويل بنكي، أو على ماكينة البطاقات، أو غير ذلك. النقد في المتجر يُحصَّل على نقطة البيع.",
      reference_required: "أضف مرجعاً لهذه الدفعة — اسم المندوب، أو رقم التحويل أو إيصال الماكينة.",
    }[this.reason];
    return locale === "ar" ? ar : en;
  }
}

/** The shopper's deposit is confirmed: only the store can cancel now, which refunds it (design §5). */
export class DepositNotCancellableError extends DomainError {
  readonly code = "deposit_not_cancellable";
  constructor() {
    super("The deposit on this order is confirmed; the store must cancel it");
    this.name = "DepositNotCancellableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تم تأكيد العربون على هذا الطلب، لذا لا يمكن إلغاؤه من هنا. تواصل مع المتجر لإلغائه واسترداد العربون."
      : "Your deposit for this order is confirmed, so it can't be cancelled here. Contact the store to cancel it and get your deposit back.";
  }
}
