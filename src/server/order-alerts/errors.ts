import { DomainError, type Locale } from "@/shared/errors";

export class InvalidPushSubscriptionError extends DomainError {
  readonly code = "invalid_push_subscription";
  constructor(public readonly reason: string) {
    super(`Invalid push subscription: ${reason}`);
    this.name = "InvalidPushSubscriptionError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تعذر تفعيل الإشعارات على هذا المتصفح. حاول مرة أخرى."
      : "Could not enable notifications on this browser. Please try again.";
  }
}
