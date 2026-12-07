import { DomainError, type Locale } from "@/shared/errors";

/**
 * None of these messages ever carries a credential, a request body or a
 * gateway response body — only fixed text and, at most, an HTTP status.
 */

/** The callback's signature did not verify. Never acted on. */
export class WebhookSignatureError extends Error {
  constructor() {
    super("gateway webhook signature invalid");
    this.name = "WebhookSignatureError";
  }
}

/** The callback is not a shape we can verify at all (missing fields, wrong types). */
export class WebhookPayloadError extends Error {
  constructor(public readonly reason: string) {
    super(`gateway webhook payload invalid: ${reason}`);
    this.name = "WebhookPayloadError";
  }
}

/** Paymob documents no settlement/payout API (addendum §A2). */
export class GatewaySettlementUnsupportedError extends Error {
  constructor(provider: string) {
    super(`${provider} has no documented settlement API`);
    this.name = "GatewaySettlementUnsupportedError";
  }
}

/** Creating a payment failed. `outcome` says whether the gateway answered (declined) or not (unknown). */
export class GatewayPaymentStartError extends Error {
  constructor(public readonly outcome: "declined" | "unknown", public readonly detail: string) {
    super(`gateway payment start ${outcome}: ${detail}`);
    this.name = "GatewayPaymentStartError";
  }
}

/** The encryption key for stored credentials is missing or malformed. Operator error. */
export class CredentialsKeyMissingError extends Error {
  constructor() {
    super("PAYMENT_CREDENTIALS_KEY is not set to a base64-encoded 32-byte key");
    this.name = "CredentialsKeyMissingError";
  }
}

export class GatewayNotConnectedError extends DomainError {
  readonly code = "gateway_not_connected";
  constructor() { super("No payment gateway is connected"); this.name = "GatewayNotConnectedError"; }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "الدفع الإلكتروني غير متاح لهذا المتجر" : "Online payment isn't available for this store";
  }
}

export class GatewayConnectionTestError extends DomainError {
  readonly code = "gateway_connection_failed";
  constructor(readonly reason: "unauthorized" | "unreachable" | "unexpected_response") {
    super(`Gateway connection test failed: ${reason}`);
    this.name = "GatewayConnectionTestError";
  }
  messageFor(locale: Locale): string {
    if (this.reason === "unauthorized") {
      return locale === "ar" ? "رفضت Paymob مفتاح الـ API. تأكد منه وحاول مرة أخرى." : "Paymob rejected the API key. Check it and try again.";
    }
    if (this.reason === "unreachable") {
      return locale === "ar" ? "تعذّر الوصول إلى Paymob الآن. حاول مرة أخرى بعد قليل." : "Paymob could not be reached. Try again in a moment.";
    }
    return locale === "ar" ? "ردّت Paymob بشكل غير متوقع. حاول مرة أخرى." : "Paymob answered unexpectedly. Try again.";
  }
}

export class GatewayAccountInUseError extends DomainError {
  readonly code = "gateway_account_in_use";
  constructor() { super("This gateway account is connected to another store"); this.name = "GatewayAccountInUseError"; }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "حساب Paymob هذا مربوط بمتجر آخر على ServeOS. افصله من هناك أولاً."
      : "This Paymob account is already connected to another ServeOS store. Disconnect it there first.";
  }
}

export class GatewayConfigInvalidError extends DomainError {
  readonly code = "gateway_config_invalid";
  constructor(readonly field: string) { super(`Invalid gateway configuration: ${field}`); this.name = "GatewayConfigInvalidError"; }
  messageFor(locale: Locale): string {
    const en: Record<string, string> = {
      secretKey: "Enter the secret key.",
      publicKey: "Enter the public key.",
      apiKey: "Enter the API key.",
      hmacSecret: "Enter the HMAC secret.",
      integrationIds: "Enter at least one integration ID (card or wallet), as digits only.",
      mode: "Choose test or live mode.",
      window: "The payment window must be between 10 and 120 minutes.",
      encryption: "Online payment can't be connected yet: the platform's credential key is not configured. Contact ServeOS support.",
      previewLive: "Preview is for test mode only. In live mode, try checkout on your store as a customer would.",
    };
    const ar: Record<string, string> = {
      secretKey: "أدخل المفتاح السري (Secret key).",
      publicKey: "أدخل المفتاح العام (Public key).",
      apiKey: "أدخل مفتاح الـ API.",
      hmacSecret: "أدخل مفتاح HMAC.",
      integrationIds: "أدخل رقم تكامل واحداً على الأقل (بطاقة أو محفظة)، أرقاماً فقط.",
      mode: "اختر وضع الاختبار أو الوضع الفعلي.",
      window: "يجب أن تكون مهلة الدفع بين 10 و120 دقيقة.",
      encryption: "لا يمكن ربط الدفع الإلكتروني بعد: مفتاح تشفير بيانات الدخول غير مُعدّ على المنصة. تواصل مع دعم ServeOS.",
      previewLive: "المعاينة لوضع الاختبار فقط. في الوضع الفعلي جرّب الدفع من متجرك كما يفعل العميل.",
    };
    return (locale === "ar" ? ar : en)[this.field] ?? (locale === "ar" ? "إعدادات غير صحيحة" : "Invalid settings");
  }
}

/** The shopper cannot (re)start payment: already paid, expired, cancelled, or too many attempts. */
export class PaymentNotStartableError extends DomainError {
  readonly code = "payment_not_startable";
  constructor(readonly reason: "paid" | "expired" | "cancelled" | "too_many_attempts" | "not_gateway" | "test_mode" | "starting") {
    super(`Payment cannot be started: ${reason}`);
    this.name = "PaymentNotStartableError";
  }
  messageFor(locale: Locale): string {
    const en = {
      paid: "This order is already paid.",
      expired: "The time to pay for this order has run out.",
      cancelled: "This order was cancelled.",
      too_many_attempts: "Too many payment attempts for this order. Please contact the store.",
      not_gateway: "This order is not paid online.",
      test_mode: "Online payment isn't available for this store right now. Please contact the store.",
      starting: "A payment for this order is being started in another window. Try again in a moment.",
    } as const;
    const ar = {
      paid: "تم دفع هذا الطلب بالفعل.",
      expired: "انتهت مهلة الدفع لهذا الطلب.",
      cancelled: "تم إلغاء هذا الطلب.",
      too_many_attempts: "محاولات دفع كثيرة لهذا الطلب. يرجى التواصل مع المتجر.",
      not_gateway: "هذا الطلب لا يُدفع إلكترونياً.",
      test_mode: "الدفع الإلكتروني غير متاح لهذا المتجر الآن. يرجى التواصل مع المتجر.",
      starting: "يجري بدء دفع لهذا الطلب في نافذة أخرى. حاول مرة أخرى بعد قليل.",
    } as const;
    return (locale === "ar" ? ar : en)[this.reason];
  }
}
