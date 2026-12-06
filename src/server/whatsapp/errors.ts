import { DomainError, type Locale } from "@/shared/errors";

/** The number Meta returned is already an active connection — here or on
 *  another store. Deliberately does not say which store. */
export class WhatsappNumberAlreadyLinkedError extends DomainError {
  readonly code = "whatsapp_number_already_linked";
  constructor(public readonly sameTenant: boolean) {
    super("WhatsApp number is already linked");
    this.name = "WhatsappNumberAlreadyLinkedError";
  }
  messageFor(locale: Locale): string {
    if (this.sameTenant) {
      return locale === "ar" ? "هذا الرقم متصل بالفعل بمتجرك." : "This number is already connected to your store.";
    }
    return locale === "ar"
      ? "هذا الرقم متصل بالفعل بمتجر آخر على ServeOS. افصله من هناك أولاً."
      : "This number is already connected to another ServeOS store. Disconnect it there first.";
  }
}

/** The deployment is missing what it needs to complete or protect a connection
 *  (Meta app id / secret / signup configuration, or the token encryption key). */
export class WhatsappNotConfiguredError extends DomainError {
  readonly code = "whatsapp_not_configured";
  constructor() {
    super("WhatsApp connection is not configured on this deployment");
    this.name = "WhatsappNotConfiguredError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "ربط واتساب غير متاح بعد. يرجى المحاولة لاحقاً."
      : "Connecting WhatsApp isn't available yet. Please try again later.";
  }
}

/** Meta refused the signup code (expired — it lives ~30 seconds — or already
 *  used) or one of the follow-up calls. Safe to show; carries no Meta detail. */
export class WhatsappSignupFailedError extends DomainError {
  readonly code = "whatsapp_signup_failed";
  constructor() {
    super("WhatsApp signup could not be completed");
    this.name = "WhatsappSignupFailedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تعذر إكمال الربط مع واتساب. يرجى المحاولة مرة أخرى."
      : "We couldn't finish connecting with WhatsApp. Please try again.";
  }
}

/** The signup finished, but which number to link could not be established:
 *  the popup's selection matched nothing the signup covers, or several numbers
 *  are unconnected and none was picked. */
export class WhatsappNumberSelectionError extends WhatsappSignupFailedError {
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لم نتمكن من تحديد الرقم الذي اخترته. يرجى المحاولة مرة أخرى واختيار الرقم في نافذة واتساب."
      : "We couldn't tell which number you chose. Please try again and pick the number in the WhatsApp window.";
  }
}

/** The number's stored credential no longer works; only reconnecting fixes it. */
export class WhatsappNeedsReconnectError extends DomainError {
  readonly code = "whatsapp_needs_reconnect";
  constructor() {
    super("WhatsApp number needs reconnecting");
    this.name = "WhatsappNeedsReconnectError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "يحتاج هذا الرقم إلى إعادة الربط. استخدم «إعادة الربط»."
      : "This number needs reconnecting. Use Reconnect to restore it.";
  }
}

/** WhatsApp could not be reached just now. Nothing was changed. */
export class WhatsappUnreachableError extends DomainError {
  readonly code = "whatsapp_unreachable";
  constructor() {
    super("WhatsApp could not be reached");
    this.name = "WhatsappUnreachableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تعذر الوصول إلى واتساب الآن. يرجى المحاولة مرة أخرى."
      : "We couldn't reach WhatsApp just now. Please try again.";
  }
}
