import { DomainError, type Locale } from "@/shared/errors";

/** A campaign or messaging request the store cannot make as asked. The message
 *  is written for the merchant: it says what to change. */
export class MessagingError extends DomainError {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "MessagingError";
  }
  messageFor(_locale: Locale): string {
    return this.message;
  }
}
