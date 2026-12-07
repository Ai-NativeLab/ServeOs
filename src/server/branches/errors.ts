import { DomainError, type Locale } from "@/shared/errors";

export class BranchNotFoundError extends DomainError {
  readonly code = "branch_not_found";
  constructor() {
    super("Branch not found");
    this.name = "BranchNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "الفرع غير موجود" : "Branch not found";
  }
}

/** A delivery-area or governorate input the service refuses (G4, #226). Merchant-facing. */
export class DeliveryAreaInputError extends DomainError {
  readonly code = "delivery_area_invalid";
  constructor(public readonly detail: string) {
    super(detail);
    this.name = "DeliveryAreaInputError";
  }
  messageFor(): string {
    return this.detail;
  }
}
