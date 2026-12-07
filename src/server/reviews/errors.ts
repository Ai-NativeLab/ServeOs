import { DomainError, type Locale } from "@/shared/errors";

export class ReviewNotFoundError extends DomainError {
  readonly code = "review_not_found";
  constructor() {
    super("Review not found");
    this.name = "ReviewNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "التقييم غير موجود" : "Review not found";
  }
}
