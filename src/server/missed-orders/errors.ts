import { DomainError, type Locale } from "@/shared/errors";

export class MissedOrderNotFoundError extends DomainError {
  readonly code = "missed_order_not_found";
  constructor() {
    super("Missed order not found");
    this.name = "MissedOrderNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لم يتم العثور على الطلب الفائت" : "Missed order not found";
  }
}

/** The record is no longer open (converted, dismissed) or cannot be acted on. */
export class MissedOrderStateError extends DomainError {
  readonly code = "missed_order_state";
  constructor(private readonly detail = "This missed order was already converted or dismissed") {
    super(detail);
    this.name = "MissedOrderStateError";
  }
  messageFor(): string {
    return this.detail;
  }
}
