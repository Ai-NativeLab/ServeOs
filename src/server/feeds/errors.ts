import { DomainError, type Locale } from "@/shared/errors";

/** "Refresh now" while a feed fetch is already rebuilding the same feed. */
export class FeedBusyError extends DomainError {
  readonly code = "feed_busy";
  constructor() {
    super("This feed is being rebuilt right now");
    this.name = "FeedBusyError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "يتم تحديث هذا الملف الآن. حاول مرة أخرى بعد دقيقة."
      : "This feed is being rebuilt right now. Try again in a minute.";
  }
}
