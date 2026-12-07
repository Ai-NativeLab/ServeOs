import { DomainError, type Locale } from "@/shared/errors";
import { createI18n, type MessageKey } from "@/lib/i18n";
import type { MissedOrderReason } from "@/server/missed-orders/schema";

/**
 * A shopper order refused by the store's own protection rules (G6, #236).
 * Worded from the storefront dictionary (`apiError.<code>`), so the route's
 * text and the checkout's are the same sentence. `missedReason` is what the
 * attempt is kept as in the missed-orders list; null when it is not kept
 * (the shopper is mid-confirmation, not refused).
 */
export abstract class OrderProtectionError extends DomainError {
  abstract readonly missedReason: MissedOrderReason | null;
  messageFor(locale: Locale): string {
    return createI18n(locale).t(`apiError.${this.code}` as MessageKey);
  }
}

/**
 * Neutral on purpose (spec §3, §6): a blocked number and an automated
 * submission get the same sentence, which says neither.
 */
export class OrderNotAcceptedError extends OrderProtectionError {
  readonly code = "order_not_accepted";
  constructor(public readonly missedReason: "blocked_phone" | "bot_suspected") {
    super(`Order not accepted: ${missedReason}`);
    this.name = "OrderNotAcceptedError";
  }
}

/**
 * The bot check's time floor or hidden field tripped (review fix). A real
 * shopper can trip either (a fast autofill, an over-eager password manager),
 * so the answer is "try again in a moment", not a refusal: the checkout keeps
 * what they typed. Kept as a missed order (`bot_suspected`), never followed up.
 */
export class OrderRetryLaterError extends OrderProtectionError {
  readonly code = "order_retry_later";
  readonly missedReason = "bot_suspected" as const;
  constructor() {
    super("Submitted too fast or with the hidden field filled");
    this.name = "OrderRetryLaterError";
  }
}

export class PhoneOrderLimitError extends OrderProtectionError {
  readonly code = "phone_order_limit";
  readonly missedReason = "phone_limit" as const;
  constructor(public readonly limit: number) {
    super(`Daily order limit for this phone reached (${limit})`);
    this.name = "PhoneOrderLimitError";
  }
}

/** A code was sent; the checkout asks for it. Not a refusal, so not kept. */
export class PhoneConfirmationRequiredError extends OrderProtectionError {
  readonly code = "phone_confirmation_required";
  readonly missedReason = null;
  constructor(public readonly sentTo: string) {
    super("Phone confirmation required");
    this.name = "PhoneConfirmationRequiredError";
  }
}

export class PhoneCodeInvalidError extends OrderProtectionError {
  readonly code = "phone_code_invalid";
  readonly missedReason = null;
  constructor() {
    super("Phone code invalid");
    this.name = "PhoneCodeInvalidError";
  }
}

/** Too many wrong guesses, or expired: the shopper failed confirmation. */
export class PhoneCodeLockedError extends OrderProtectionError {
  readonly code = "phone_code_locked";
  readonly missedReason = "phone_unconfirmed" as const;
  constructor() {
    super("Phone code locked or expired");
    this.name = "PhoneCodeLockedError";
  }
}

export class PhoneCodeRateLimitedError extends OrderProtectionError {
  readonly code = "phone_code_rate_limited";
  readonly missedReason = "phone_unconfirmed" as const;
  constructor() {
    super("Phone codes rate limited");
    this.name = "PhoneCodeRateLimitedError";
  }
}

export class PhoneCodeSendFailedError extends OrderProtectionError {
  readonly code = "phone_code_send_failed";
  readonly missedReason = "phone_unconfirmed" as const;
  constructor() {
    super("Phone code could not be sent");
    this.name = "PhoneCodeSendFailedError";
  }
}

export class CheckoutSessionExpiredError extends OrderProtectionError {
  readonly code = "checkout_session_expired";
  readonly missedReason = null;
  constructor() {
    super("Checkout session missing or expired");
    this.name = "CheckoutSessionExpiredError";
  }
}

/** A merchant-side refusal on the blocklist or settings screens. */
export class OrderProtectionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderProtectionConfigError";
  }
}
